#!/usr/bin/env node
'use strict';
// Idempotent installer and doctor for the context recovery hook.
//
// Usage:
//   node scripts/context-recovery-install.js [--settings PATH] [--doctor] [--uninstall]
//
// Install: registers the Stop/Start/Prompt hooks in Claude Code's settings.json,
// configures native auto-compaction, and sets up AUTO_CLEAR for Matrix tmux sessions.
// Doctor: reports effective configuration, version support, measurement sources, and gating.
//
// Two installs produce one recovery owner. Existing unrelated hooks/settings are preserved.
// Legacy clear_nudge registrations (from ~/.claude/hooks/) are migrated without duplicates.

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO_DIR = path.resolve(__dirname, '..');
const HOOK_SCRIPT = path.join(REPO_DIR, 'hooks', 'clear_nudge.py');
const HOOK_MODES = [
  { event: 'Stop', args: '--hook stop', timeout: 15000, async: false },
  { event: 'SessionStart', args: '--hook start', timeout: 3000, async: true },
  { event: 'UserPromptSubmit', args: '--hook prompt', timeout: 3000, async: true },
];

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function hookCommand(mode) {
  return `python3 "${HOOK_SCRIPT}" ${mode.args}`;
}

function isOurHook(entry) {
  if (!entry || !entry.hooks) return false;
  return entry.hooks.some(h =>
    h.command && (h.command.includes('clear_nudge.py') || h.command.includes('clear_nudge'))
  );
}

function isLegacyHook(entry) {
  if (!entry || !entry.hooks) return false;
  return entry.hooks.some(h =>
    h.command && h.command.includes('.claude/hooks/clear_nudge.py')
  );
}

function installHooks(settingsPath) {
  const settings = readJson(settingsPath) || {};
  if (!settings.hooks) settings.hooks = {};
  const changes = [];

  for (const mode of HOOK_MODES) {
    const event = mode.event;
    if (!settings.hooks[event]) settings.hooks[event] = [];
    const list = settings.hooks[event];

    // Remove legacy (home-dir) hooks and existing repo hooks
    const before = list.length;
    const filtered = list.filter(e => !isOurHook(e) && !isLegacyHook(e));

    // Add our hook
    const hookEntry = {
      hooks: [{
        type: 'command',
        command: hookCommand(mode),
        timeout: mode.timeout,
      }],
    };
    if (mode.async !== undefined) {
      hookEntry.hooks[0].async = mode.async;
    }

    // Stop hook goes first (synchronous, blocks turn); others go last
    if (event === 'Stop') {
      filtered.unshift(hookEntry);
    } else {
      filtered.push(hookEntry);
    }

    settings.hooks[event] = filtered;
    if (before !== filtered.length + 1 || before === 0) {
      changes.push(`${event}: ${before === 0 ? 'added' : 'updated'}`);
    }
  }

  // Configure native auto-compaction settings
  if (!settings.env) settings.env = {};

  // Native compaction: set CLAUDE_AUTOCOMPACT_PCT_OVERRIDE to 50% so native
  // compaction triggers before our 60% fallback. This uses documented env var.
  if (settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== '50') {
    settings.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = '50';
    changes.push('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50');
  }

  // Enable auto-clear for Matrix tmux sessions (honor explicit disable)
  if (settings.env.AUTO_CLEAR === '0') {
    // Explicit disable: preserve operator choice
  } else if (settings.env.AUTO_CLEAR !== '1') {
    settings.env.AUTO_CLEAR = '1';
    changes.push('AUTO_CLEAR=1');
  }
  if (settings.env.CLEAR_AUTO_PCT !== '60') {
    settings.env.CLEAR_AUTO_PCT = '60';
    changes.push('CLEAR_AUTO_PCT=60');
  }

  // Set autoCompact in settings if not already configured
  if (settings.autoCompact === undefined || settings.autoCompact === true) {
    settings.autoCompact = 'auto';
    changes.push('autoCompact=auto');
  }

  writeJson(settingsPath, settings);
  return changes;
}

function uninstallHooks(settingsPath) {
  const settings = readJson(settingsPath);
  if (!settings || !settings.hooks) return [];
  const changes = [];
  for (const mode of HOOK_MODES) {
    const list = settings.hooks[mode.event];
    if (!list) continue;
    const filtered = list.filter(e => !isOurHook(e) && !isLegacyHook(e));
    if (filtered.length !== list.length) {
      settings.hooks[mode.event] = filtered;
      changes.push(`${mode.event}: removed`);
    }
  }
  if (settings.env) {
    for (const key of ['AUTO_CLEAR', 'CLEAR_AUTO_PCT', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE']) {
      if (settings.env[key] !== undefined) {
        delete settings.env[key];
        changes.push(`${key}: removed`);
      }
    }
  }
  writeJson(settingsPath, settings);
  return changes;
}

function doctor(settingsPath) {
  const report = [];
  const settings = readJson(settingsPath);

  // Check hook registration
  report.push('## Hook Registration');
  if (!settings || !settings.hooks) {
    report.push('  WARNING: No hooks configured');
  } else {
    for (const mode of HOOK_MODES) {
      const list = settings.hooks[mode.event] || [];
      const ours = list.filter(isOurHook);
      const legacy = list.filter(isLegacyHook);
      if (ours.length === 1) {
        report.push(`  OK: ${mode.event} hook registered`);
      } else if (ours.length > 1) {
        report.push(`  WARNING: ${mode.event} has ${ours.length} recovery hooks (should be 1)`);
      } else {
        report.push(`  MISSING: ${mode.event} hook not registered`);
      }
      if (legacy.length > 0) {
        report.push(`  WARNING: ${mode.event} has ${legacy.length} legacy hook(s) from ~/.claude/hooks/`);
      }
    }
  }

  // Check native compaction configuration
  report.push('\n## Native Compaction');
  const env = (settings && settings.env) || {};
  const compactPct = env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  if (compactPct === '50') {
    report.push('  OK: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50 (triggers before 60% fallback)');
  } else if (compactPct) {
    const pctVal = parseInt(compactPct, 10);
    if (pctVal >= 60) {
      report.push(`  WARNING: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${compactPct} >= 60% fallback threshold`);
    } else {
      report.push(`  OK: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${compactPct}`);
    }
  } else {
    report.push('  MISSING: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE not set');
  }

  const autoCompact = settings && settings.autoCompact;
  if (autoCompact === 'auto' || autoCompact === true) {
    report.push(`  OK: autoCompact=${JSON.stringify(autoCompact)}`);
  } else if (autoCompact === false) {
    report.push('  WARNING: autoCompact is disabled');
  } else {
    report.push(`  INFO: autoCompact=${JSON.stringify(autoCompact)}`);
  }

  // Check auto-clear configuration
  report.push('\n## Auto-Clear Fallback');
  if (env.AUTO_CLEAR === '0') {
    report.push('  DISABLED: AUTO_CLEAR=0 (explicitly disabled)');
  } else if (env.AUTO_CLEAR === '1') {
    report.push('  OK: AUTO_CLEAR=1');
  } else {
    report.push('  INFO: AUTO_CLEAR not set (requires ~/.claude/auto-clear.on file)');
  }
  const autoPct = env.CLEAR_AUTO_PCT;
  if (autoPct) {
    report.push(`  OK: CLEAR_AUTO_PCT=${autoPct}`);
  } else {
    report.push('  INFO: CLEAR_AUTO_PCT not set (default 60%)');
  }

  // Check hook script exists
  report.push('\n## Hook Script');
  if (fs.existsSync(HOOK_SCRIPT)) {
    report.push(`  OK: ${HOOK_SCRIPT}`);
  } else {
    report.push(`  MISSING: ${HOOK_SCRIPT}`);
  }

  // Check TMUX_PANE propagation for detached sessions
  report.push('\n## Environment');
  const pane = process.env.TMUX_PANE;
  if (pane && /^%\d+$/.test(pane)) {
    report.push(`  OK: TMUX_PANE=${pane}`);
  } else {
    report.push('  INFO: TMUX_PANE not set (expected in tmux sessions only)');
  }

  // Check for conflicting disables
  report.push('\n## Conflicts');
  if (env.AUTO_CLEAR === '1' && autoCompact === false) {
    report.push('  WARNING: autoCompact disabled while AUTO_CLEAR enabled - no first line of defense');
  }
  if (env.AUTO_CLEAR === '0' && compactPct) {
    report.push('  INFO: AUTO_CLEAR disabled, native compaction is the only defense');
  }

  return report.join('\n');
}

// --- CLI ---
if (require.main === module) {
  const args = process.argv.slice(2);
  const settingsIdx = args.indexOf('--settings');
  const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1]
    : path.join(os.homedir(), '.claude', 'settings.json');

  if (args.includes('--doctor')) {
    console.log(doctor(settingsPath));
  } else if (args.includes('--uninstall')) {
    const changes = uninstallHooks(settingsPath);
    if (changes.length) {
      console.log('Uninstalled:', changes.join(', '));
    } else {
      console.log('Nothing to uninstall');
    }
  } else {
    const changes = installHooks(settingsPath);
    if (changes.length) {
      console.log('Installed:', changes.join(', '));
    } else {
      console.log('Already installed');
    }
  }
}

module.exports = { installHooks, uninstallHooks, doctor, isOurHook, isLegacyHook, HOOK_MODES };
