"""Roll-up validation over the current workspace tracker graph."""

from collections import defaultdict

WORK_TYPES = {"task", "bug", "surface-gap", "gap"}
NO_RELEASE_EXCEPTION = "rollup-no-release-exception"
TBD_RELEASE = "rollup-release-tbd"


def releases_above(start_ids, collections, items_by_id):
    seen = set()
    pending = list(start_ids)
    releases = set()
    while pending:
        item_id = pending.pop()
        if item_id in seen:
            continue
        seen.add(item_id)
        if items_by_id[item_id]["primaryType"] == "release":
            releases.add(item_id)
        else:
            pending.extend(collections.get(item_id, ()))
    return releases


def product_keys(fields):
    def normalize(value):
        key = "-".join(value.strip().lower().split())
        return {"ontologies": "ontology"}.get(key, key)

    explicit = {normalize(value) for name in ("product", "productLine", "productKey")
                if isinstance(value := fields.get(name), str) and value.strip()}
    tags = fields.get("tags")
    branches = {normalize(tag[7:]) for tag in tags if isinstance(tag, str) and tag.startswith("branch-") and tag[7:]} if isinstance(tags, list) else set()
    return explicit or branches


def audit_rollups(items, edges, fields_by_id, indexed_membership, as_of, policy):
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

    def label(item_id):
        item = by_id[item_id]
        return item.get("issueKey") or item_id

    findings = []

    def finding(code, message, ids, severity="error"):
        findings.append({"code": code, "severity": severity, "message": message, "itemIds": ids, "relationshipIds": []})

    release_members = defaultdict(list)
    milestone_refs = defaultdict(set)
    for item in items:
        if item["primaryType"] == "milestone" and item.get("milestoneKind") != "index":
            for ref in (item["id"], item.get("issueKey"), item["title"]):
                if ref:
                    milestone_refs[ref].add(item["id"])
    allowed_milestones = set()
    for ref in policy.get("directWorkMilestones", []):
        matches = milestone_refs[ref]
        if len(matches) > 1:
            finding("rollup-policy-milestone-ambiguous",
                    f"rollupPolicy.directWorkMilestones entry {ref!r} matches multiple milestones. Use a unique issue key or ID.",
                    [], "warning")
        else:
            allowed_milestones.update(matches)
    release_work_tag = policy.get("releaseWorkTag", "release-work").strip().casefold()
    tbd_release_tag = policy.get("tbdReleaseTag", "release-tbd").casefold()
    own_date_tag = policy.get("ownDateTag", "own-date").strip().casefold()
    tbd_releases = {item["id"] for item in items if item["primaryType"] == "release"
                    and any(tag.strip().casefold() == tbd_release_tag for tag in item.get("tags", []))}
    no_release_field = policy.get("noReleaseReasonField", "noReleaseReason")
    products = {item["id"]: product_keys(fields_by_id[item["id"]]) for item in items}
    work_count = 0
    for work in items:
        work_id = work["id"]
        status = str(fields_by_id[work_id].get("status") or "").lower()
        if work["primaryType"] not in WORK_TYPES or "backlog" in work["typeTags"] or status == "backlog" or work["isComplete"]:
            continue
        work_count += 1
        fields = fields_by_id[work_id]
        features = contributing_features[work_id]
        direct_parents = collections[work_id]
        in_release_directly = any(by_id[parent]["primaryType"] == "release" for parent in direct_parents)
        release_work = any(tag.strip().casefold() == release_work_tag for tag in work.get("tags", []))
        releases = sorted(releases_above(direct_parents, collections, by_id)
                          or releases_above(features, collections, by_id))
        raw_reason = fields.get(no_release_field)
        reason = raw_reason.strip()[:500] if isinstance(raw_reason, str) else ""
        no_release = not releases and bool(reason)
        needs_no_feature = no_release and work["primaryType"] == "task"
        if not features and not needs_no_feature and not (release_work and in_release_directly):
            finding("rollup-feature-missing", "Open work needs an active contributes-to link to a feature.", [work_id])
        keeps_own_date = any(tag.strip().casefold() == own_date_tag for tag in work.get("tags", []))
        if no_release:
            exception = "No release or feature by design" if needs_no_feature else "No release by design"
            finding(NO_RELEASE_EXCEPTION, f"{exception}: {reason}", [work_id], "info")
        elif len(releases) != 1 and (releases or not direct_parents.intersection(allowed_milestones)):
            message = f"Open work needs exactly one release. Found {len(releases)}."
            if not releases and no_release_field in fields:
                message += " A no-release exception requires a reason."
            finding("rollup-release-count", message, [work_id, *releases])
        if len(releases) == 1 and not any(work.get(field) for field in ("startDate", "dueDate", "forecastDate")):
            release = by_id[releases[0]]
            if release.get("dueDate"):
                work["inheritedTarget"] = {"date": release["dueDate"], "releaseId": release["id"],
                                           "releaseTitle": release["title"]}
        for release_id in releases:
            release = by_id[release_id]
            release_members[release_id].append(work_id)
            target = release.get("dueDate")
            if not target:
                if release_id not in tbd_releases:
                    finding("rollup-release-undated", f"Release {label(release_id)} has no target date.", [work_id, release_id])
            elif target < as_of:
                finding("rollup-release-overdue", f"Open work is past the {target} target for {label(release_id)}.", [work_id, release_id])
            if target and work.get("dueDate"):
                if not keeps_own_date:
                    finding("rollup-work-dated-in-release", f"Open work has its own due date inside dated release {label(release_id)}.", [work_id, release_id], "warning")
                elif work["dueDate"] > target:
                    finding("rollup-work-dated-after-release", f"Due date {work['dueDate']} is after the {target} target of release {label(release_id)}.", [work_id, release_id], "warning")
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
    for release_id in sorted(tbd_releases):
        count = len(release_members[release_id])
        finding(TBD_RELEASE, f"Release {label(release_id)} is to be determined and contains {count} open work item{'s' if count != 1 else ''}.", [release_id], "info")
    severity_order = {"error": 0, "warning": 1, "info": 2}
    findings.sort(key=lambda row: (severity_order[row["severity"]], row["code"], row["itemIds"]))
    return work_count, findings
