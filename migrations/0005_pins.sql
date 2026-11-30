-- Pinned notes: when the note was pinned to the top of its lists, or NULL.
ALTER TABLE notes ADD COLUMN pinned_at INTEGER;

CREATE INDEX idx_notes_user_pinned ON notes(user_id, pinned_at) WHERE pinned_at IS NOT NULL;
