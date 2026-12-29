-- Allow large UTF-8 text data files to store their bytes in the immutable R2
-- blob store alongside binary files (`encoding = 'utf8-blob'`).
-- Existing `utf8` and `binary` rows are untouched. Like `binary`, a `utf8-blob`
-- row keeps `content` as '' (column is NOT NULL) and enforces a 64-char
-- lowercase SHA-256 `blob_digest` plus non-negative `size_bytes`.
-- Uses ltrim instead of a GLOB character class, which D1 can refuse as too
-- complex (see drizzle/0059_theme_binary_files.sql).
DROP TRIGGER IF EXISTS `storefront_theme_files_encoding_insert`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `storefront_theme_files_encoding_update`;
--> statement-breakpoint
CREATE TRIGGER `storefront_theme_files_encoding_insert`
BEFORE INSERT ON `storefront_theme_files`
WHEN NOT (
  (NEW.`encoding` = 'utf8' AND NEW.`blob_digest` IS NULL AND NEW.`size_bytes` IS NULL)
  OR (
    NEW.`encoding` IN ('binary', 'utf8-blob')
    AND NEW.`content` = ''
    AND NEW.`size_bytes` IS NOT NULL AND NEW.`size_bytes` >= 0
    AND NEW.`blob_digest` IS NOT NULL
    AND length(NEW.`blob_digest`) = 64
    AND ltrim(NEW.`blob_digest`, '0123456789abcdef') = ''
  )
)
BEGIN
  SELECT RAISE(ABORT, 'storefront_theme_files: encoding, blob_digest, size_bytes and content disagree');
END;
--> statement-breakpoint
CREATE TRIGGER `storefront_theme_files_encoding_update`
BEFORE UPDATE ON `storefront_theme_files`
WHEN NOT (
  (NEW.`encoding` = 'utf8' AND NEW.`blob_digest` IS NULL AND NEW.`size_bytes` IS NULL)
  OR (
    NEW.`encoding` IN ('binary', 'utf8-blob')
    AND NEW.`content` = ''
    AND NEW.`size_bytes` IS NOT NULL AND NEW.`size_bytes` >= 0
    AND NEW.`blob_digest` IS NOT NULL
    AND length(NEW.`blob_digest`) = 64
    AND ltrim(NEW.`blob_digest`, '0123456789abcdef') = ''
  )
)
BEGIN
  SELECT RAISE(ABORT, 'storefront_theme_files: encoding, blob_digest, size_bytes and content disagree');
END;
