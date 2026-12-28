'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { readJsonFile } = require('./settings-io');

const SECRET_API_KEY_NAME = 'claudeProfileSelector.apiKey';
const NO_AUTH_SENTINEL = 'omniroute-no-auth';

function cleanKey(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed === NO_AUTH_SENTINEL) return '';
  return trimmed;
}

async function resolveApiKey(workspacePath, context) {
  // 1. VS Code SecretStorage (preferred — never written to git)
  if (context?.secrets) {
    try {
      const secret = cleanKey(await context.secrets.get(SECRET_API_KEY_NAME));
      if (secret) return secret;
    } catch {}
  }

  // 2. Workspace .claude/settings.local.json (and settings.json)
  if (workspacePath) {
    for (const rel of ['settings.local.json', 'settings.json']) {
      const j = readJsonFile(path.join(workspacePath, '.claude', rel));
      const k = cleanKey(
        j?.env?.ANTHROPIC_AUTH_TOKEN ||
        j?.env?.ANTHROPIC_API_KEY ||
        j?.env?.OMNIROUTE_API_KEY
      );
      if (k) return k;
    }
  }

  // 3. Global ~/.claude/settings.json
  const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
  const globalKey = cleanKey(
    globalCfg?.env?.ANTHROPIC_AUTH_TOKEN ||
    globalCfg?.env?.ANTHROPIC_API_KEY ||
    globalCfg?.env?.OMNIROUTE_API_KEY
  );
  if (globalKey) return globalKey;

  // 4. Environment variables
  return cleanKey(
    process.env.OMNIROUTE_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN ||
    process.env.ANTHROPIC_API_KEY
  );
}

module.exports = {
  SECRET_API_KEY_NAME,
  NO_AUTH_SENTINEL,
  cleanKey,
  resolveApiKey,
};
