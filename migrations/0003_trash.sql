-- The purge job looks for notes deleted before a cutoff, across every user.
CREATE INDEX idx_notes_deleted ON notes(deleted_at) WHERE deleted_at IS NOT NULL;
