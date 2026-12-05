// Adds or removes the Antigravity in Chrome MCP server in Antigravity's mcp_config.json.
// Usage:
//   node configure-mcp.mjs add    --name agy-chrome --node <node.exe> --server <server.mjs> [--config <path>]
//   node configure-mcp.mjs remove --name agy-chrome --server <server.mjs> [--config <path>] [--force]
// The file is backed up before every change and re-read after writing; other entries are left untouched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = { action: argv[0], force: false };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--force') out.force = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
  }
  return out;
}

function fail(message) {
  console.error(`configure-mcp: ${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
if (!['add', 'remove'].includes(args.action)) fail('first argument must be "add" or "remove".');
if (!args.name) fail('--name is required.');
if (!args.server) fail('--server is required.');
if (args.action === 'add' && !args.node) fail('--node is required for "add".');

// Documented global location for Antigravity (App, IDE and CLI): ~/.gemini/config/mcp_config.json
const configPath = args.config || path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const samePath = (a, b) => typeof a === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

let config = { mcpServers: {} };
const existed = fs.existsSync(configPath);
if (existed) {
  const raw = fs.readFileSync(configPath, 'utf8').replace(/^﻿/, '');
  try {
    config = raw.trim() ? JSON.parse(raw) : { mcpServers: {} };
  } catch (e) {
    fail(`${configPath} is not valid JSON (${e.message}). Fix it first; nothing was changed.`);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    fail(`${configPath} does not contain a JSON object; nothing was changed.`);
  }
} else if (args.action === 'remove') {
  console.log(`configure-mcp: ${configPath} does not exist; nothing to remove.`);
  process.exit(0);
}

if (!config.mcpServers || typeof config.mcpServers !== 'object') config.mcpServers = {};
const current = config.mcpServers[args.name];

if (args.action === 'add') {
  const unchanged = current && current.command === args.node
    && Array.isArray(current.args) && current.args.length === 1 && samePath(current.args[0], args.server);
  if (unchanged) {
    console.log(`configure-mcp: "${args.name}" in ${configPath} is already up to date.`);
    process.exit(0);
  }
  config.mcpServers[args.name] = {
    ...(current && typeof current === 'object' ? current : {}),
    command: args.node,
    args: [args.server],
  };
} else {
  if (!current) {
    console.log(`configure-mcp: "${args.name}" is not in ${configPath}; nothing to remove.`);
    process.exit(0);
  }
  const pointsHere = Array.isArray(current.args) && current.args.some((a) => samePath(a, args.server));
  if (!pointsHere && !args.force) {
    console.log(`configure-mcp: kept "${args.name}" because it points to another copy (${JSON.stringify(current.args)}). Use --force to remove it.`);
    process.exit(0);
  }
  delete config.mcpServers[args.name];
}

let backupPath = null;
if (existed) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  backupPath = `${configPath}.bak-${stamp}`;
  fs.copyFileSync(configPath, backupPath);
} else {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
}

fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
try {
  JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (e) {
  if (backupPath) fs.copyFileSync(backupPath, configPath);
  fail(`the written file could not be read back (${e.message}); the backup was restored.`);
}

console.log(`configure-mcp: ${args.action === 'add' ? 'added/updated' : 'removed'} "${args.name}" in ${configPath}`);
if (backupPath) console.log(`configure-mcp: backup saved as ${backupPath}`);
