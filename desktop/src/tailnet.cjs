'use strict';
const net = require('node:net');
const requireTailnet = process.env.HERMES_WORKSPACE_REQUIRE_TAILNET === '1';
if (!requireTailnet) console.error('Legacy workspace transport: tailnet enforcement is not enabled. Provision pinned tailnet addresses and SSH keys before setting HERMES_WORKSPACE_REQUIRE_TAILNET=1.');

function isTailnetAddress(value) {
  const host = String(value || '').replace(/^\[|\]$/g, '');
  if (net.isIP(host) === 4) return host.split('.')[0] === '100' && Number(host.split('.')[1]) >= 64 && Number(host.split('.')[1]) <= 127;
  if (net.isIP(host) !== 6 || host.includes('%')) return false;
  return new URL(`http://[${host}]`).hostname.startsWith('[fd7a:115c:a1e0:');
}

// Literal addresses avoid DNS rebinding and SSH configuration aliases.
function isTailnetHost(value) {
  const host = String(value || '').replace(/^[^@]*@/, '').replace(/^\[|\]$/g, '');
  return isTailnetAddress(host) || (process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK === '1' && ['127.0.0.1', '::1'].includes(host));
}

// A Tailscale Serve name: ASCII labels under ts.net. Not the bare domain, no trailing dot, no punycode.
const isServeName = (host) => /^(?:(?!xn--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+ts\.net$/.test(host);

function tailscaleIpHelp(machine = 'the machine you are connecting to') {
  return `Use a literal Tailscale IP address, not a .ts.net name. Run 'tailscale ip -4' on ${machine} and use the 100.x.y.z address it prints.`;
}

// Strict mode does no DNS: a MagicDNS-looking SSH target gets the repair
// instructions, while every other invalid target keeps its caller's error.
function sshTailscaleNameError(value, machine) {
  if (!requireTailnet) return '';
  const host = String(value || '').replace(/^[^@]*@/, '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  return isServeName(host) ? tailscaleIpHelp(machine) : '';
}

// serveName: also accept an https/wss Tailscale Serve name, for a backend that answers only its public name.
// Callers that dial a raw tailnet host (desktop viewer, noVNC) leave it off.
function tailnetUrl(url, serveName = false) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const serve = serveName && ['https:', 'wss:'].includes(url.protocol) && !url.username && !url.password && isServeName(host);
  // Existing fixture opt-in also covers loopback CDP; never set it on a service.
  return !requireTailnet || isTailnetAddress(host) || serve || (process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK === '1' && ['127.0.0.1', '::1', 'localhost'].includes(host));
}

// The Hermes Webapp address the chat pane may load, or '' when refused. A Webapp
// session can run shell commands on its host, so only Tailscale Serve's HTTPS
// names and this machine (a local Hermes or an SSH tunnel) qualify. A .ts.net
// name is certificate-bound, and the view holds no Workspace bridge, so
// rebinding one gains nothing.
function hermesWebappUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.username || url.password || url.search || url.hash) return '';
    const host = url.hostname.toLowerCase();
    const allowed = url.protocol === 'https:' ? isServeName(host) : url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(host);
    return allowed ? url.href : '';
  } catch { return ''; }
}

const SSH_OPTIONS = requireTailnet ? ['-F', 'none', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none', '-o', 'CanonicalizeHostname=no'] : [];
module.exports = { requireTailnet, isTailnetAddress, isTailnetHost, isServeName, sshTailscaleNameError, tailnetUrl, hermesWebappUrl, SSH_OPTIONS };
