/**
 * UniFi module (fork) — `ncl unifi`, the agent-facing door to the UniFi
 * broker. Agent containers have no route to the LAN; the broker (a separate
 * host service, not part of NanoClaw) holds the gateway credential and
 * NanoClaw only forwards a fixed, create-only set of actions to it.
 */
import './resource.js';
