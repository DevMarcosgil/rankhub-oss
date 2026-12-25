-- GoHighLevel parity W8.2 (communities: announcement channel). Additive: one column, default 0 = an ordinary channel.
--   mem_channels.announcement   1 = only moderators and staff may start a post here; members still read and comment. Used only when CRM_COMMUNITY_CHANNEL_TOOLS=1.
ALTER TABLE mem_channels ADD COLUMN announcement TINYINT NOT NULL DEFAULT 0;
