"""Factory roll-up validation over the current workspace tracker graph."""

from collections import defaultdict

WORK_TYPES = {"task", "bug", "surface-gap", "gap"}

def product_keys(fields):
    def normalize(value):
        key = "-".join(value.strip().lower().split())
        return {"ontologies": "ontology"}.get(key, key)

    explicit = {normalize(value) for name in ("product", "productLine", "productKey")
                if isinstance(value := fields.get(name), str) and value.strip()}
    tags = fields.get("tags")
    branches = {normalize(tag[7:]) for tag in tags if isinstance(tag, str) and tag.startswith("branch-") and tag[7:]} if isinstance(tags, list) else set()
    return explicit or branches


def audit_rollups(items, edges, fields_by_id, indexed_membership, as_of):
    by_id = {item["id"]: item for item in items}
    collections = defaultdict(set)
    contributing_features = defaultdict(set)
    for child, parent in indexed_membership:
        if child in by_id and parent in by_id:
            collections[child].add(parent)
    for edge in edges:
        if edge["state"] != "active":
            continue
        source, target = edge["sourceId"], edge["targetId"]
        if source not in by_id or target not in by_id:
            continue
        relationship = edge["relationshipType"]
        if relationship in {"in-collection", "part-of-launch"}:
            collections[source].add(target)
        elif relationship == "has-item":
            collections[target].add(source)
        elif relationship == "contributes-to" and by_id[target]["primaryType"] == "feature":
            contributing_features[source].add(target)

    def releases_above(start_ids):
        seen = set()
        frontier = set(start_ids)
        while frontier:
            releases = {item_id for item_id in frontier if by_id[item_id]["primaryType"] == "release"}
            if releases:
                return releases
            seen.update(frontier)
            frontier = set().union(*(collections[item_id] for item_id in frontier)) - seen
        return set()

    def label(item_id):
        item = by_id[item_id]
        return item.get("issueKey") or item_id

    findings = []

    def finding(code, message, ids, severity="error"):
        findings.append({"code": code, "severity": severity, "message": message, "itemIds": ids, "relationshipIds": []})

    release_members = defaultdict(list)
    products = {item["id"]: product_keys(fields_by_id[item["id"]]) for item in items}
    work_count = 0
    for work in items:
        work_id = work["id"]
        status = str(fields_by_id[work_id].get("status") or "").lower()
        if work["primaryType"] not in WORK_TYPES or "backlog" in work["typeTags"] or status == "backlog" or work["isComplete"]:
            continue
        work_count += 1
        features = contributing_features[work_id]
        if not features:
            finding("rollup-feature-missing", "Open work needs an active contributes-to link to a feature.", [work_id])
        releases = sorted(releases_above(collections[work_id]) or releases_above(features))
        if len(releases) != 1:
            finding("rollup-release-count", f"Open work needs exactly one release. Found {len(releases)}.", [work_id, *releases])
        for release_id in releases:
            release = by_id[release_id]
            release_members[release_id].append(work_id)
            target = release.get("dueDate")
            if not target:
                finding("rollup-release-undated", f"Release {label(release_id)} has no target date.", [work_id, release_id])
            elif target < as_of:
                finding("rollup-release-overdue", f"Open work is past the {target} target for {label(release_id)}.", [work_id, release_id])
            if target and work.get("dueDate"):
                finding("rollup-work-dated-in-release", f"Open work has its own due date inside dated release {label(release_id)}.", [work_id, release_id], "warning")
            work_products = products[work_id] or set().union(*(products[feature] for feature in features))
            release_products = products[release_id]
            if work_products and release_products and work_products.isdisjoint(release_products):
                finding("rollup-release-product", f"Release {label(release_id)} is assigned to a different product.", [work_id, release_id])
            elif not work_products or not release_products:
                finding("rollup-product-unverified", f"Product match for {label(release_id)} could not be verified from tracker fields or branch tags.", [work_id, release_id], "warning")

    for release_id, members in release_members.items():
        if by_id[release_id]["isComplete"]:
            for work_id in sorted(members):
                finding("rollup-closed-release-open-work", f"Closed release {label(release_id)} still contains open work.", [work_id, release_id])
    findings.sort(key=lambda row: (row["severity"] != "error", row["code"], row["itemIds"]))
    return work_count, findings
