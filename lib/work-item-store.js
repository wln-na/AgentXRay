const crypto = require('node:crypto');
const fsp = require('node:fs/promises');

const { WORK_ITEM_STATE_FILE } = require('./config');
const { atomicWrite } = require('./fs-utils');

const STORE_VERSION = 1;

function emptyStore() {
  return { version: STORE_VERSION, operations: [] };
}

function cleanId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function uniqueIds(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(cleanId).filter(Boolean))];
}

function normalizeGroup(group) {
  if (!group || typeof group !== 'object') return null;
  const sessionRefs = Array.isArray(group.session_refs)
    ? group.session_refs
        .filter((ref) => ref && typeof ref === 'object')
        .map((ref) => ({
          platform: cleanId(ref.platform),
          agent: cleanId(ref.agent),
          session_id: cleanId(ref.session_id),
        }))
        .filter((ref) => ref.platform && ref.session_id)
    : [];
  const taskRefs = Array.isArray(group.task_refs)
    ? group.task_refs
        .filter((ref) => ref && typeof ref === 'object')
        .map((ref) => ({
          platform: cleanId(ref.platform),
          agent: cleanId(ref.agent),
          session_id: cleanId(ref.session_id),
          task_id: cleanId(ref.task_id || ref.key),
        }))
        .filter((ref) => ref.platform && ref.session_id && ref.task_id)
    : [];
  if (!sessionRefs.length && !taskRefs.length) return null;
  return { session_refs: sessionRefs, task_refs: taskRefs };
}

function normalizeOperation(operation) {
  if (!operation || typeof operation !== 'object') return null;
  const type = operation.operation === 'merge' || operation.operation === 'split' ? operation.operation : null;
  if (!type) return null;
  const sourceWorkItemIds = uniqueIds(operation.source_work_item_ids);
  if (type === 'merge' && sourceWorkItemIds.length < 2) return null;
  const sourceWorkItemId = cleanId(operation.source_work_item_id);
  if (type === 'split' && !sourceWorkItemId) return null;
  const groups =
    type === 'split'
      ? Array.isArray(operation.groups)
        ? operation.groups.map(normalizeGroup).filter(Boolean)
        : []
      : [];
  if (type === 'split' && groups.length < 2) return null;
  return {
    operation: type,
    operation_id: cleanId(operation.operation_id) || crypto.randomUUID(),
    source_work_item_ids: sourceWorkItemIds,
    source_work_item_id: sourceWorkItemId,
    result_work_item_id: cleanId(operation.result_work_item_id),
    groups,
    confirmation: cleanId(operation.confirmation),
    confirmed_at: cleanId(operation.confirmed_at),
    updated_at: cleanId(operation.updated_at),
  };
}

function normalizeStore(value) {
  if (!value || typeof value !== 'object') return emptyStore();
  const operations = Array.isArray(value.operations) ? value.operations.map(normalizeOperation).filter(Boolean) : [];
  return { version: STORE_VERSION, operations };
}

async function loadWorkItemStore(filePath = WORK_ITEM_STATE_FILE) {
  try {
    return normalizeStore(JSON.parse(await fsp.readFile(filePath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return emptyStore();
    throw new Error(`Work Item state is unreadable: ${error.message}`);
  }
}

async function saveWorkItemStore(store, filePath = WORK_ITEM_STATE_FILE) {
  const normalized = normalizeStore(store);
  await atomicWrite(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function operationId(operation, fields) {
  return `${operation}-${crypto.createHash('sha1').update(JSON.stringify(fields)).digest('hex').slice(0, 16)}`;
}

async function recordMerge({
  sourceWorkItemIds,
  resultWorkItemId,
  confirmation,
  filePath = WORK_ITEM_STATE_FILE,
  clock = () => Date.now(),
} = {}) {
  const ids = uniqueIds(sourceWorkItemIds);
  if (ids.length < 2) throw new Error('merge requires at least two Work Item IDs');
  const now = new Date(clock()).toISOString();
  const store = await loadWorkItemStore(filePath);
  const operation = normalizeOperation({
    operation: 'merge',
    operation_id: operationId('merge', ids.sort()),
    source_work_item_ids: ids,
    result_work_item_id: resultWorkItemId,
    confirmation,
    confirmed_at: now,
    updated_at: now,
  });
  const operations = store.operations.filter((entry) => entry.operation_id !== operation.operation_id);
  operations.push(operation);
  return saveWorkItemStore({ ...store, operations }, filePath);
}

async function recordSplit({
  sourceWorkItemId,
  groups,
  confirmation,
  filePath = WORK_ITEM_STATE_FILE,
  clock = () => Date.now(),
} = {}) {
  const source = cleanId(sourceWorkItemId);
  const normalizedGroups = (Array.isArray(groups) ? groups : []).map(normalizeGroup).filter(Boolean);
  if (!source || normalizedGroups.length < 2) throw new Error('split requires a source ID and at least two groups');
  const now = new Date(clock()).toISOString();
  const store = await loadWorkItemStore(filePath);
  const operation = normalizeOperation({
    operation: 'split',
    operation_id: operationId('split', { source, groups: normalizedGroups }),
    source_work_item_id: source,
    groups: normalizedGroups,
    confirmation,
    confirmed_at: now,
    updated_at: now,
  });
  const operations = store.operations.filter(
    (entry) => !(entry.operation === 'split' && entry.source_work_item_id === source)
  );
  operations.push(operation);
  return saveWorkItemStore({ ...store, operations }, filePath);
}

module.exports = {
  emptyStore,
  normalizeGroup,
  normalizeOperation,
  normalizeStore,
  loadWorkItemStore,
  saveWorkItemStore,
  recordMerge,
  recordSplit,
};
