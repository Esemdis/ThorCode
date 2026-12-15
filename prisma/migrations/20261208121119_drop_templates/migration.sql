-- THO-1119: Template and TemplateItem were travel-bag's packing templates.
-- Nothing reads or writes them any more: no route, util or script queries
-- either table. This destroys any rows still in them; there is no undo short
-- of a backup.

-- DropForeignKey
ALTER TABLE "Template" DROP CONSTRAINT "Template_user_id_fkey";

-- DropForeignKey
ALTER TABLE "TemplateItem" DROP CONSTRAINT "TemplateItem_template_id_fkey";

-- DropTable
DROP TABLE "Template";

-- DropTable
DROP TABLE "TemplateItem";

