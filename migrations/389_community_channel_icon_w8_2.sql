-- GoHighLevel parity W8.2 (communities: channel emoji). Additive: one nullable column.
--   mem_channels.icon   an emoji shown before the channel name (NULL = none). Used only when CRM_COMMUNITY_CHANNEL_TOOLS=1.
ALTER TABLE mem_channels ADD COLUMN icon VARCHAR(32) NULL;
