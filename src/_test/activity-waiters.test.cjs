const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const ts = require('typescript');

const source = path.resolve(__dirname, '../activities.ts');
const compiled = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 }
}).outputText;
const mock = {
    EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
    TreeItem: class {},
    TreeItemCollapsibleState: { None: 0, Expanded: 2 }
};
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    return request === 'vscode' ? mock : originalLoad.call(this, request, parent, isMain);
};
const loaded = new Module(source, module);
loaded.filename = source;
loaded.paths = module.paths;
try { loaded._compile(compiled, source); } finally { Module._load = originalLoad; }
const { beginActivity, getActivityForWorkspace } = loaded.exports;

async function check(action, expected) {
    const workspace = { name: action };
    const deployment = beginActivity(workspace, action, () => {});
    deployment.pause();
    const checkpoint = deployment.checkpoint();
    getActivityForWorkspace(workspace)[action]();
    const result = await Promise.race([
        checkpoint,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 250))
    ]);
    assert.equal(result, expected, `${action} must wake a checkpoint held by a different handle`);
}

(async () => {
    await check('resume', true);
    await check('cancel', false);
    const empty = beginActivity({ name: 'empty' }, 'empty', () => {});
    empty.setTotalFiles(0, 3);
    empty.succeed();
    assert.equal(empty.entry.percent, 100, 'A completed deployment with no transfers must report completion');
    console.log('PASS: deployment resume and cancel wake shared activity checkpoints');
})().catch(error => { console.error(error); process.exitCode = 1; });