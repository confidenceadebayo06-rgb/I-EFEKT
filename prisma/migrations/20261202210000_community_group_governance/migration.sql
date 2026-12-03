-- Backward-compatible community and group governance fields.
-- Existing memberships remain ACTIVE; existing spaces remain PUBLIC and OPEN.
ALTER TABLE `Community`
  ADD COLUMN `category` VARCHAR(40) NOT NULL DEFAULT 'GENERAL',
  ADD COLUMN `purpose` VARCHAR(1000) NOT NULL DEFAULT '',
  ADD COLUMN `rules` TEXT NULL,
  ADD COLUMN `joinPolicy` VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  ADD COLUMN `visibility` VARCHAR(20) NOT NULL DEFAULT 'PUBLIC',
  ADD COLUMN `maxMembers` INTEGER NOT NULL DEFAULT 500,
  ADD COLUMN `ownerId` VARCHAR(191) NULL,
  ADD COLUMN `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

UPDATE `Community` SET `rules` = '' WHERE `rules` IS NULL;
ALTER TABLE `Community` MODIFY COLUMN `rules` TEXT NOT NULL;

ALTER TABLE `CommunityMember`
  ADD COLUMN `role` VARCHAR(20) NOT NULL DEFAULT 'MEMBER',
  ADD COLUMN `status` VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN `requestedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `approvedAt` DATETIME(3) NULL;

ALTER TABLE `SocialGroup`
  ADD COLUMN `description` VARCHAR(1000) NOT NULL DEFAULT '',
  ADD COLUMN `category` VARCHAR(40) NOT NULL DEFAULT 'GENERAL',
  ADD COLUMN `purpose` VARCHAR(1000) NOT NULL DEFAULT '',
  ADD COLUMN `rules` TEXT NULL,
  ADD COLUMN `joinPolicy` VARCHAR(20) NOT NULL DEFAULT 'OPEN',
  ADD COLUMN `visibility` VARCHAR(20) NOT NULL DEFAULT 'PUBLIC',
  ADD COLUMN `maxMembers` INTEGER NOT NULL DEFAULT 500,
  ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

UPDATE `SocialGroup` SET `rules` = '' WHERE `rules` IS NULL;
ALTER TABLE `SocialGroup` MODIFY COLUMN `rules` TEXT NOT NULL;

ALTER TABLE `GroupMember`
  ADD COLUMN `role` VARCHAR(20) NOT NULL DEFAULT 'MEMBER',
  ADD COLUMN `status` VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN `joinedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

-- Preserve existing group ownership in the membership role where the owner is present.
UPDATE `GroupMember` gm
JOIN `SocialGroup` sg ON sg.`id` = gm.`groupId`
SET gm.`role` = 'OWNER'
WHERE gm.`userId` = sg.`ownerId`;

-- Backfill a missing active OWNER membership for legacy groups when the owner account exists.
-- Orphan ownerId values are deliberately skipped for manual review rather than violating the User foreign key.
INSERT INTO `GroupMember` (`id`, `groupId`, `userId`, `role`, `status`, `joinedAt`)
SELECT CONCAT('legacy-owner-', REPLACE(UUID(), '-', '')), sg.`id`, sg.`ownerId`, 'OWNER', 'ACTIVE', sg.`createdAt`
FROM `SocialGroup` sg
INNER JOIN `User` ownerUser ON ownerUser.`id` = sg.`ownerId`
LEFT JOIN `GroupMember` gm ON gm.`groupId` = sg.`id` AND gm.`userId` = sg.`ownerId`
WHERE gm.`id` IS NULL;
