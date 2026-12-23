import { ID, DEFAULT_PROMPT, onCreateMessage, onRenderMessage, startLiveClock, onDesignationChange, onProviderUrlChange, refreshMarkerStyles } from './runtime.js';
import { CacheMenu } from './menu.js';

function supported() {
  return game.release.generation === 14 && game.system.id === 'pf2e' && /^8\./.test(game.system.version);
}
// No async hook return value: PF2e and Foundry retain control of chat rendering.
function safely(callback) {
  return (...args) => { try { callback(...args); } catch { /* An unavailable item/card is not a chat error. */ } };
}
Hooks.once('init', () => {
  if (!supported()) return;
  const register = (key, options) => game.settings.register(ID, key, { config: true, scope: 'client', ...options });
  register('gmId', {
    name: 'Designated GM', hint: 'Choose the GM who can use Spell Cache and highlights. Disabled turns off highlighting and requests.',
    scope: 'world', default: '', onChange: safely(onDesignationChange),
    type: new foundry.data.fields.StringField({ blank: true, choices: () => Object.fromEntries([
      ['', 'Disabled'], ...(game.users?.filter(user => user.isGM).map(user => [user.id, user.name]) ?? [])
    ]) })
  });
  register('autoRequest', {
    name: 'Request highlights for new spells', hint: 'Off by default. Only the designated GM browser will send uncached, newly created spell descriptions to the configured provider. Requests may cost money.',
    scope: 'world', type: Boolean, default: false
  });
  register('providerUrl', {
    name: 'Chat completions URL', hint: 'Full OpenAI-compatible chat/completions endpoint. HTTPS or HTTP loopback only. Changing it clears the session key.',
    type: String, default: '', onChange: onProviderUrlChange
  });
  register('model', { name: 'Provider model', hint: 'Exact model identifier accepted by your endpoint.', type: String, default: '' });
  register('prompt', {
    name: 'Clause selection prompt', hint: 'Requests must return a JSON array of exact clauses or []. Change this or the model, then explicitly force reprocess to replace cached results.',
    type: String, default: DEFAULT_PROMPT
  });
  register('color', { name: 'Marker color', hint: 'Hex color, such as #ffeb00.', type: String, default: '#ffeb00', onChange: safely(refreshMarkerStyles) });
  register('opacity', {
    name: 'Marker opacity', hint: 'Keep spell text readable.', type: Number, default: 0.3,
    range: { min: 0.05, max: 0.5, step: 0.05 }, onChange: safely(refreshMarkerStyles)
  });
  register('concurrency', { name: 'Concurrent requests', hint: 'Shared limit for live and compendium requests.', type: Number, default: 2, range: { min: 1, max: 4, step: 1 } });
  game.settings.registerMenu(ID, 'cache', {
    name: 'Spell Cache', label: 'Open Spell Cache', hint: 'Set a session-only provider key, process the spell compendium, or transfer cached highlights.',
    icon: 'fa-solid fa-highlighter', type: CacheMenu, restricted: true
  });
  Hooks.on('renderChatMessageHTML', safely(onRenderMessage));
  Hooks.once('ready', () => {
    startLiveClock();
    Hooks.on('createChatMessage', safely(onCreateMessage));
  });
});
