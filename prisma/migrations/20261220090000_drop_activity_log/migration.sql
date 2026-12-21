-- THO-1143: ActivityLog was written on every sync and wishlist visit, and nothing
-- read it: its only route, GET /wishlists/:id/activity, had no caller. This
-- destroys every stored activity entry; there is no undo short of a backup.

-- DropForeignKey
ALTER TABLE "ActivityLog" DROP CONSTRAINT "ActivityLog_wishlist_id_fkey";

-- DropTable
DROP TABLE "ActivityLog";

