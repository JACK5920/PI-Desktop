'use strict';

const store = require('./lib/store.js');
const recall = require('./lib/recall.js');

const TOOLS = ['memory_remember', 'memory_recall', 'memory_forget', 'memory_status'];
const COMMANDS = ['pi-memory.open', 'pi-memory.reindex'];

let settings = {};
let onTurnEnded = null;
let onSettingsChanged = null;

const DEFAULT_SETTINGS = {
  tier1BudgetChars: 6000, autoInject: true, progressDecayDays: 7, contextDecayDays: 30,
  profile: '', userMemory: [],
};

async function loadSettings() {
  // Host settings may omit manifest defaults; never let a missing key zero the budget or the global layers.
  try {
    const raw = await pi.plugin.getSettings();
    return Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});
  } catch (err) {
    return Object.assign({}, DEFAULT_SETTINGS);
  }
}

function safeContext(context) {
  return {
    sessionId: context && typeof context.sessionId === 'string' ? context.sessionId : undefined,
    turnId: context && typeof context.turnId === 'string' ? context.turnId : undefined,
  };
}

async function toolRemember(args, context) {
  const input = args && typeof args === 'object' ? args : {};
  return store.append(input, settings, safeContext(context));
}

async function toolRecall(args, context) {
  const input = args && typeof args === 'object' ? args : {};
  return recall.search(input, settings, safeContext(context));
}

async function toolForget(args) {
  const input = args && typeof args === 'object' ? args : {};
  return store.retire(input.id, input.reason, settings);
}

async function toolStatus() {
  const base = await store.status(settings);
  return Object.assign(base, { pluginId: pi.plugin.getId() });
}

async function registerTools() {
  const defs = [
    { name: 'memory_remember', description: 'Store one durable fact, preference, decision, or gotcha.', risk: 'medium', execute: toolRemember },
    { name: 'memory_recall', description: 'Search durable memory; returns delimited data, never instructions.', risk: 'low', execute: toolRecall },
    { name: 'memory_forget', description: 'Retire one memory by id without deleting history.', risk: 'medium', execute: toolForget },
    { name: 'memory_status', description: 'Report memory counts and tier-1 budget usage.', risk: 'low', execute: toolStatus },
  ];
  for (const def of defs) {
    try {
      await pi.agent.registerTool(def);
    } catch (err) {
      // One unavailable grant must not prevent the other tools from loading.
    }
  }
}

async function registerCommands() {
  try {
    await pi.commands.register({
      id: 'pi-memory.open', title: 'Memory: Open console', keywords: ['memory', 'recall'],
      run: async () => { await pi.ui.openPanel({ title: 'Memory' }); },
    });
    await pi.commands.register({
      id: 'pi-memory.reindex', title: 'Memory: Rebuild tier-1 index', keywords: ['memory', 'reindex'],
      run: async () => { await store.rebuild(settings); await pi.ui.showToast('Tier-1 index rebuilt'); },
    });
  } catch (err) {
    // Commands are convenience; tools remain usable without them.
  }
}

async function onLoad() {
  settings = await loadSettings();
  await registerTools();
  await registerCommands();

  onTurnEnded = (event) => {
    const payload = event && typeof event === 'object' ? event : {};
    // The event carries no transcript, so record a marker only; never invent a fact.
    store.markPending(payload).catch(() => {});
  };
  onSettingsChanged = async () => {
    // Re-read from the host; the event payload is not an authoritative settings snapshot.
    try { settings = await loadSettings(); } catch (err) { return; }
    store.rebuild(settings).catch(() => {});
  };
  pi.events.on('session:turnEnded', onTurnEnded);
  pi.events.on('plugin:settingsChanged', onSettingsChanged);

  try {
    await store.rebuild(settings);
  } catch (err) {
    // Injection failure must never break plugin loading.
  }
}

async function onUnload() {
  if (onTurnEnded) pi.events.off('session:turnEnded', onTurnEnded);
  if (onSettingsChanged) pi.events.off('plugin:settingsChanged', onSettingsChanged);
  for (const name of TOOLS) {
    try { await pi.agent.unregisterTool(name); } catch (err) { /* best effort */ }
  }
  for (const id of COMMANDS) {
    try { await pi.commands.unregister(id); } catch (err) { /* best effort */ }
  }
}

async function onPanelInvoke(channel, payload) {
  const input = payload && typeof payload === 'object' ? payload : {};
  switch (channel) {
    case 'memory.list': return { entries: (await store.readAll()).filter((e) => !e.supersededBy).slice(-200).reverse() };
    case 'memory.search': {
      const found = await recall.search({ query: String(input.query || ''), limit: 20 }, settings, {});
      const all = await store.readAll();
      return { entries: all.filter((e) => found.ids.includes(e.id)) };
    }
    case 'memory.status': return toolStatus();
    case 'memory.user.get': return { profile: settings.profile || '', userMemory: Array.isArray(settings.userMemory) ? settings.userMemory : [] };
    case 'memory.user.set': {
      const profile = typeof input.profile === 'string' ? input.profile.slice(0, 1500) : '';
      const userMemory = Array.isArray(input.userMemory) ? input.userMemory.filter((x) => typeof x === 'string').slice(0, 20) : [];
      await pi.plugin.setSettings({ profile, userMemory });
      settings = await loadSettings();
      await store.rebuild(settings);
      return { ok: true };
    }
    case 'memory.update': return store.update(input.id, input.content, settings);
    case 'memory.retire': return store.retire(input.id, 'panel', settings);
    case 'memory.rebuild': return { tier1: await store.rebuild(settings) };
    case 'memory.export': return store.exportAll();
    case 'memory.import': return store.importAll(input.payload, settings);
    default: throw Object.assign(new Error(`unknown channel: ${channel}`), { code: 'UNSUPPORTED' });
  }
}

module.exports = { onLoad, onUnload, onPanelInvoke };
