declare const __ENABLE_CDP_DRIVER__: boolean;
declare const __ENABLE_MCP_BRIDGE__: boolean;
declare const __AUTO_UPDATE_CHECK__: boolean;
declare const __IP_REGION_LOOKUP__: boolean;

/** Whether this build declares the `debugger` permission (see wxt.config.ts). */
export const ENABLE_CDP_DRIVER: boolean = __ENABLE_CDP_DRIVER__;

/** Whether this build includes the MCP server. Off for now: users can neither see it nor turn it on (see wxt.config.ts). */
export const ENABLE_MCP_BRIDGE: boolean = __ENABLE_MCP_BRIDGE__;

/** Whether this build looks for new releases by itself. Off in test builds, which must not use the network. */
export const AUTO_UPDATE_CHECK: boolean = __AUTO_UPDATE_CHECK__;

/** Whether this build looks up the country of the user's IP address (see ip-region.ts). Off in test builds, which must not use the network. */
export const IP_REGION_LOOKUP: boolean = __IP_REGION_LOOKUP__;
