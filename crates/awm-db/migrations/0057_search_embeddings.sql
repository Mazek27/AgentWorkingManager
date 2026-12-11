
CREATE TABLE IF NOT EXISTS search_embeddings (
  doc_id TEXT PRIMARY KEY NOT NULL,
  model TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS search_docs_embeddings_ad AFTER DELETE ON search_docs BEGIN
  DELETE FROM search_embeddings WHERE doc_id = old.kind || ':' || old.ref_id;
END;
