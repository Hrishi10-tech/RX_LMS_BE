-- One image or short video attached to a component request.
--
-- Requesters need to show what they mean: a photo of the damaged part, the
-- label on the component they're after, the shelf it should have been on.
-- Mirrors Feedback.attachmentPath / attachmentMime rather than inventing a
-- second shape, and stays a single file per request — the ask was "upload
-- image and view in request", not a gallery.
--
-- The bytes live on disk under uploads/component-requests/; only the relative
-- path and the MIME type are stored here.
ALTER TABLE "ComponentRequest" ADD COLUMN IF NOT EXISTS "attachmentPath" TEXT;
ALTER TABLE "ComponentRequest" ADD COLUMN IF NOT EXISTS "attachmentMime" TEXT;
