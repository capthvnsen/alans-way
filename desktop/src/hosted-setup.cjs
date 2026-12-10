'use strict';

// The first stable release starts new setups only on a server the user already
// controls. Leave the hosted implementation in place behind this one switch;
// profiles that already claimed a hosted computer keep using it either way.
const HOSTED_SETUP_ENABLED = false;

module.exports = { HOSTED_SETUP_ENABLED };
