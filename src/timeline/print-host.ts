// The standalone renderer receives a parsed document and never uses editor storage.
export const useEditorLifecycle = () => ({ isLoading: false, error: null, theme: 'light', markDirty: () => {} });
export const useCollaborativeEditor = () => ({ status: 'disconnected' });
export const useResolvedTrackerReference = () => null;
export const navigateToTrackerReference = () => {};
