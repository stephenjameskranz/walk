// Builds the one-tap "Walk" iPhone Shortcut:  node tools/make-shortcut.mjs
// Writes site/walk-shortcut.plist, unsigned. iPhones need it signed, on a Mac signed in to iCloud:
//   shortcuts sign --mode anyone --input Walk-unsigned.shortcut --output Walk.shortcut
// No token is stored in the file: the iPhone asks for it when the shortcut is added.
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const API = 'https://moop-walk.moop-walk.workers.dev/api/phone/';
const TRACCAR = { BundleIdentifier: 'org.traccar.client.TraccarClient', TeamIdentifier: 'YW49KTJKFW', Name: 'Traccar Client' };
const id = () => randomUUID().toUpperCase();
const actions = [];

// Appends an action; returns a reference to its output, if named.
function add(name, params = {}, output) {
  const uid = id();
  actions.push({ WFWorkflowActionIdentifier: name, WFWorkflowActionParameters: output ? { ...params, UUID: uid } : params });
  return output && { Type: 'ActionOutput', OutputName: output, OutputUUID: uid };
}
const variable = (ref) => ({ Value: ref, WFSerializationType: 'WFTextTokenAttachment' });
const text = (before, ref) => ({ Value: { string: before + '\ufffc', attachmentsByRange: { [`{${before.length}, 1}`]: ref } }, WFSerializationType: 'WFTextTokenString' });

function call(what, token, post) {
  const p = { WFURL: text(`${API}${what}?token=`, token), WFHTTPMethod: post ? 'POST' : 'GET' };
  if (post) Object.assign(p, { Advanced: true, ShowHeaders: false, WFHTTPBodyType: 'JSON',
    WFJSONValues: { Value: { WFDictionaryFieldValueItems: [] }, WFSerializationType: 'WFDictionaryFieldValue' } });
  const page = add('is.workflow.actions.downloadurl', p, 'Contents of URL');
  return add('is.workflow.actions.detect.text', { WFInput: variable(page) }, 'Text');
}
const traccar = (intent) => add(`${TRACCAR.BundleIdentifier}.${intent}`, { AppIntentDescriptor: { ...TRACCAR, AppIntentIdentifier: intent } });
// An alert stays on screen until it is tapped; a notification is easy to miss.
const show = (title, ref) => add('is.workflow.actions.alert', { WFAlertActionTitle: title, WFAlertActionMessage: text('', ref), WFAlertActionCancelButtonShown: false });
const GROUP = id(), MENU = id();
const menu = (mode, extra) => add('is.workflow.actions.choosefrommenu', { GroupingIdentifier: MENU, WFControlFlowMode: mode, ...extra });
const branch = (mode, extra) => add('is.workflow.actions.conditional', { GroupingIdentifier: GROUP, WFControlFlowMode: mode, ...extra });

const token = add('is.workflow.actions.gettext', { WFTextActionText: '' }, 'Phone code');
const status = call('status', token, false);
branch(0, { WFCondition: 99, WFConditionalActionString: 'WALKING', WFInput: { Type: 'Variable', Variable: variable(status) } });
// A walk is running: show its time and distance, and offer to end it.
menu(0, { WFMenuPrompt: text('', status), WFMenuItems: ['Keep walking', 'End walk'] });
menu(1, { WFMenuItemTitle: 'Keep walking' });
menu(1, { WFMenuItemTitle: 'End walk' });
traccar('StopTrackingIntent');
show('Walk', call('end', token, true));
menu(2);
branch(1);
const started = call('start', token, true);
traccar('StartTrackingIntent');
show('Walk', started);
branch(2);

const shortcut = {
  WFWorkflowName: 'Walk', WFWorkflowActions: actions,
  WFWorkflowImportQuestions: [{ ActionIndex: 0, Category: 'Parameter', ParameterKey: 'WFTextActionText', DefaultValue: '',
    Text: 'Paste your phone code, from the walk control panel' }],
  WFWorkflowIcon: { WFWorkflowIconStartColor: 4292093695, WFWorkflowIconGlyphNumber: 59446 },
  WFWorkflowTypes: [], WFQuickActionSurfaces: [], WFWorkflowInputContentItemClasses: [], WFWorkflowOutputContentItemClasses: [],
  WFWorkflowHasOutputFallback: false, WFWorkflowHasShortcutInputVariables: false,
  WFWorkflowMinimumClientVersion: 900, WFWorkflowMinimumClientVersionString: '900', WFWorkflowClientVersion: '2605.0.5',
};

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function xml(v) {
  if (Array.isArray(v)) return `<array>${v.map(xml).join('')}</array>`;
  if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
  if (typeof v === 'number') return `<integer>${v}</integer>`;
  if (typeof v === 'string') return `<string>${esc(v)}</string>`;
  return `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${xml(x)}`).join('')}</dict>`;
}
writeFileSync('site/walk-shortcut.plist', `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${xml(shortcut)}</plist>
`);
console.log(actions.length, 'actions');
