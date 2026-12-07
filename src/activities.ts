import * as vscode from 'vscode';

export type ActivityState = 'running' | 'paused' | 'canceling' | 'succeeded' | 'failed' | 'canceled';
export type ActivityStageState = 'waiting' | 'running' | 'paused' | 'succeeded' | 'failed' | 'canceled';

export interface ActivityStage {
    readonly name: string;
    state: ActivityStageState;
    detail?: string;
    startedAt?: number;
    finishedAt?: number;
}

export interface ActivityEntry {
    readonly id: number;
    readonly workspaceName: string;
    readonly packageName: string;
    readonly startedAt: number;
    state: ActivityState;
    detail: string;
    targetName?: string;
    finishedAt?: number;
    matchedFiles?: number;
    skippedFiles?: number;
    totalFiles?: number;
    processedFiles?: number;
    failedFiles?: number;
    percent?: number;
    readonly stages: ActivityStage[];
    readonly retry: () => PromiseLike<void> | void;
    readonly openOutput?: () => void;
}

class ActivityStore {
    private readonly changed = new vscode.EventEmitter<void>();
    private readonly entries: ActivityEntry[] = [];
    private readonly workspaceActivities = new WeakMap<object, ActivityEntry>();
    private readonly waiters = new WeakMap<ActivityEntry, Array<() => void>>();
    private nextId = 1;

    public readonly onDidChange = this.changed.event;

    public begin(workspace: any, packageName: string, retry: () => PromiseLike<void> | void,
                 openOutput?: () => void): ActivityHandle {
        const entry: ActivityEntry = {
            id: this.nextId++,
            workspaceName: workspace && workspace.name ? workspace.name : 'Workspace',
            packageName,
            startedAt: Date.now(),
            state: 'running',
            detail: 'Preparing deployment',
            stages: [],
            retry,
            openOutput,
        };
        this.entries.unshift(entry);
        this.trim();
        this.workspaceActivities.set(workspace, entry);
        this.changed.fire();
        return new ActivityHandle(this, entry);
    }

    public getAll(): ActivityEntry[] {
        return this.entries.slice();
    }

    public get(id: number): ActivityEntry | undefined {
        return this.entries.find(entry => entry.id === id);
    }

    public getForWorkspace(workspace: any): ActivityHandle | undefined {
        const entry = this.workspaceActivities.get(workspace);
        return entry && this.isActive(entry) ? new ActivityHandle(this, entry) : undefined;
    }

    public update(entry: ActivityEntry): void {
        this.changed.fire();
    }

    public wait(entry: ActivityEntry): Promise<void> {
        return new Promise<void>(resolve => {
            const waiters = this.waiters.get(entry) || [];
            waiters.push(resolve);
            this.waiters.set(entry, waiters);
        });
    }

    public release(entry: ActivityEntry): void {
        const waiters = this.waiters.get(entry) || [];
        this.waiters.delete(entry);
        waiters.forEach(resolve => resolve());
    }

    public clearCompleted(): void {
        for (let index = this.entries.length - 1; index >= 0; --index) {
            const state = this.entries[index].state;
            if (state === 'succeeded' || state === 'failed') {
                this.entries.splice(index, 1);
            }
        }
        this.changed.fire();
    }

    public clearCanceled(): void {
        for (let index = this.entries.length - 1; index >= 0; --index) {
            if (this.entries[index].state === 'canceled') {
                this.entries.splice(index, 1);
            }
        }
        this.changed.fire();
    }

    public dispose(): void {
        this.changed.dispose();
    }

    public isActive(entry: ActivityEntry): boolean {
        return entry.state === 'running' || entry.state === 'paused' || entry.state === 'canceling';
    }

    private trim(): void {
        while (this.entries.length > 50) {
            const lastCompleted = this.entries.map((entry, index) => ({ entry, index }))
                .reverse().find(item => !this.isActive(item.entry));
            if (!lastCompleted) {
                return;
            }
            this.entries.splice(lastCompleted.index, 1);
        }
    }
}

export class ActivityHandle {
    constructor(private readonly store: ActivityStore, public readonly entry: ActivityEntry) {
    }

    public stage(name: string, detail?: string): void {
        let stage = this.entry.stages.find(item => item.name === name);
        if (stage && (stage.state === 'running' || stage.state === 'paused')) {
            stage.detail = detail;
            this.entry.detail = detail || name;
            this.store.update(this.entry);
            return;
        }
        for (const item of this.entry.stages) {
            if (item.state === 'running' || item.state === 'paused') {
                item.state = 'succeeded';
                item.finishedAt = Date.now();
            }
        }
        if (!stage) {
            stage = { name, state: 'running', startedAt: Date.now(), detail };
            this.entry.stages.push(stage);
        } else {
            stage.state = 'running';
            stage.startedAt = stage.startedAt || Date.now();
            stage.finishedAt = undefined;
            stage.detail = detail;
        }
        this.entry.detail = detail || name;
        this.store.update(this.entry);
    }

    public update(detail: string): void {
        this.entry.detail = detail;
        const current = this.entry.stages.find(item => item.state === 'running' || item.state === 'paused');
        if (current) {
            current.detail = detail;
        }
        this.store.update(this.entry);
    }

    public setTarget(targetName: string): void {
        this.entry.targetName = targetName;
        this.store.update(this.entry);
    }

    public setMatchedFiles(matchedFiles: number): void {
        this.entry.matchedFiles = Math.max(0, matchedFiles);
        this.store.update(this.entry);
    }

    public setTotalFiles(totalFiles: number, skippedFiles = 0): void {
        this.entry.totalFiles = Math.max(0, totalFiles);
        this.entry.skippedFiles = Math.max(0, skippedFiles);
        this.entry.processedFiles = 0;
        this.entry.failedFiles = 0;
        this.entry.percent = 0;
        this.store.update(this.entry);
    }

    public progressFile(failed = false): void {
        this.entry.processedFiles = Math.min(
            this.entry.totalFiles || 0,
            (this.entry.processedFiles || 0) + 1
        );
        if (failed) {
            this.entry.failedFiles = (this.entry.failedFiles || 0) + 1;
        }
        this.entry.percent = this.entry.totalFiles
            ? Math.round((this.entry.processedFiles / this.entry.totalFiles) * 100)
            : 0;
        this.store.update(this.entry);
    }

    public async checkpoint(): Promise<boolean> {
        while (this.entry.state === 'paused' || this.entry.state === 'running') {
            if (this.entry.state === 'paused') {
                await this.store.wait(this.entry);
                continue;
            }
            return true;
        }
        return false;
    }

    public get isCanceled(): boolean {
        return this.entry.state === 'canceling' || this.entry.state === 'canceled';
    }

    public pause(): void {
        if (this.entry.state !== 'running') {
            return;
        }
        this.entry.state = 'paused';
        const stage = this.entry.stages.find(item => item.state === 'running');
        if (stage) {
            stage.state = 'paused';
        }
        this.entry.detail = 'Paused; waiting for the current safe boundary';
        this.store.update(this.entry);
        this.releaseWaiters();
    }

    public resume(): void {
        if (this.entry.state !== 'paused') {
            return;
        }
        this.entry.state = 'running';
        const stage = this.entry.stages.find(item => item.state === 'paused');
        if (stage) {
            stage.state = 'running';
        }
        this.entry.detail = 'Resuming deployment';
        this.store.update(this.entry);
        this.releaseWaiters();
    }

    public cancel(): void {
        if (!this.store.isActive(this.entry) || this.entry.state === 'canceling') {
            return;
        }
        this.entry.state = 'canceling';
        this.entry.detail = 'Cancel requested; stopping at the next safe boundary';
        this.store.update(this.entry);
        this.releaseWaiters();
    }

    public succeed(detail = 'Deployment completed'): void {
        if (!this.store.isActive(this.entry)) {
            return;
        }
        this.entry.percent = 100;
        this.finish('succeeded', detail);
    }

    public fail(error: any): void {
        if (!this.store.isActive(this.entry)) {
            return;
        }
        this.finish('failed', error instanceof Error ? error.message : String(error));
    }

    public canceled(detail = 'Deployment canceled'): void {
        if (this.entry.state !== 'canceled') {
            this.finish('canceled', detail);
        }
    }

    private finish(state: 'succeeded' | 'failed' | 'canceled', detail: string): void {
        const stageState: ActivityStageState = state === 'succeeded' ? 'succeeded' : state === 'failed' ? 'failed' : 'canceled';
        for (const stage of this.entry.stages) {
            if (stage.state === 'running' || stage.state === 'paused') {
                stage.state = stageState;
                stage.finishedAt = Date.now();
            }
        }
        this.entry.state = state;
        this.entry.detail = detail;
        this.entry.finishedAt = Date.now();
        this.store.update(this.entry);
        this.releaseWaiters();
    }

    private releaseWaiters(): void {
        this.store.release(this.entry);
    }
}

const STORE = new ActivityStore();

export function beginActivity(workspace: any, packageName: string,
                              retry: () => PromiseLike<void> | void,
                              openOutput?: () => void): ActivityHandle {
    return STORE.begin(workspace, packageName, retry, openOutput);
}

export function getActivityForWorkspace(workspace: any): ActivityHandle | undefined {
    return STORE.getForWorkspace(workspace);
}

class ActivityItem extends vscode.TreeItem {
    constructor(label: string, public readonly activity?: ActivityEntry, public readonly stage?: ActivityStage) {
        super(label, stage ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Expanded);
        if (activity) {
            this.contextValue = stage ? 'deployActivityStage' : `deployActivity.${activity.state}`;
            this.id = stage ? `${activity.id}:${stage.name}` : `${activity.id}`;
            this.tooltip = stage ? stage.detail : `${activity.packageName}: ${activity.detail}`;
        }
        if (activity && !stage) {
            this.command = {
                command: 'extension.deploy.reloaded.activities.openOutput',
                title: 'Open deployment output',
                arguments: [activity.id],
            };
        }
    }
}

class ActivityProvider implements vscode.TreeDataProvider<ActivityItem> {
    private readonly changed = new vscode.EventEmitter<any>();
    public readonly onDidChangeTreeData = this.changed.event;

    constructor() {
        STORE.onDidChange(() => this.changed.fire());
    }

    public getTreeItem(element: ActivityItem): vscode.TreeItem {
        return element;
    }

    public getChildren(element?: ActivityItem): Thenable<ActivityItem[]> {
        if (element) {
            return Promise.resolve(element.activity ? element.activity.stages.map(stage => {
                const stageIcon = stage.state === 'failed' ? 'error' :
                    stage.state === 'canceled' ? 'circle-slash' :
                    stage.state === 'succeeded' ? 'check' :
                    stage.state === 'paused' ? 'debug-pause' : 'sync~spin';
                const item = new ActivityItem(`$(${stageIcon}) ${stage.name}`, element.activity, stage);
                const stageDuration = Math.round(((stage.finishedAt || Date.now()) - (stage.startedAt || Date.now())) / 100) / 10;
                item.description = stage.name === 'Uploading' && element.activity.percent !== undefined
                    ? `${stage.state} · ${element.activity.processedFiles || 0}/${element.activity.totalFiles || 0} · ${element.activity.percent}% · ${stageDuration}s`
                    : `${stage.state} · ${stageDuration}s`;
                item.tooltip = stage.detail || stage.state;
                return item;
            }) : []);
        }

        const items = STORE.getAll().map(activity => {
            const icon = activity.state === 'failed' ? 'error' :
                activity.state === 'canceled' ? 'circle-slash' :
                activity.state === 'succeeded' ? 'check' :
                activity.state === 'paused' ? 'debug-pause' : 'sync~spin';
            const item = new ActivityItem(`$(${icon}) ${activity.packageName}`, activity);
            const duration = activity.finishedAt ? Math.max(0, activity.finishedAt - activity.startedAt) : Date.now() - activity.startedAt;
            const progress = activity.totalFiles !== undefined
                ? ` · ${activity.processedFiles || 0}/${activity.totalFiles} · ${activity.percent || 0}%${activity.skippedFiles ? ` · ${activity.skippedFiles} unchanged` : ''}`
                : activity.matchedFiles !== undefined ? ` · ${activity.matchedFiles} matched` : '';
            item.description = `${activity.state} · ${activity.workspaceName} · ${Math.round(duration / 100) / 10}s${progress}`;
            return item;
        });
        return Promise.resolve(items);
    }

    public refresh(): void {
        this.changed.fire();
    }

    public dispose(): void {
        this.changed.dispose();
    }
}

export function registerActivities(context: vscode.ExtensionContext): void {
    const provider = new ActivityProvider();
    const view = vscode.window.createTreeView('deployReloadedActivities', {
        treeDataProvider: provider,
        showCollapseAll: true,
    });
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    status.command = 'extension.deploy.reloaded.activities.show';
    status.text = '$(cloud-upload) MVPL | Deploy';
    status.tooltip = 'Show MVPL | Deploy activities';
    status.show();

    const updateStatus = () => {
        const active = STORE.getAll().filter(item => STORE.isActive(item));
        if (active.length < 1) {
            status.text = '$(cloud-upload) MVPL | Deploy';
            status.tooltip = 'Show MVPL | Deploy activities';
            return;
        }

        const progress = active.length === 1 && active[0].totalFiles !== undefined
            ? ` · ${active[0].processedFiles || 0}/${active[0].totalFiles} · ${active[0].percent || 0}%`
            : active.length === 1 && active[0].matchedFiles !== undefined
                ? ` · ${active[0].matchedFiles} matched`
                : ` · ${active.length} active`;
        status.text = `$(sync~spin) MVPL | Deploy${progress}`;
        status.tooltip = active.length === 1
            ? `${active[0].packageName}: ${active[0].detail}`
            : `${active.length} deployment activities running. Click to inspect.`;
    };
    const commandFor = (item: any): ActivityEntry | undefined => {
        if (typeof item === 'number') {
            return STORE.get(item);
        }
        if (item && item.activity) {
            return item.activity;
        }
        return item;
    };

    context.subscriptions.push(
        view,
        provider,
        status,
        STORE.onDidChange(updateStatus),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.show', async () => {
            await vscode.commands.executeCommand('deployReloadedActivities.focus');
        }),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.clear', () => STORE.clearCompleted()),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.clearCanceled', () => STORE.clearCanceled()),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.openOutput', (id: number) => {
            const entry = STORE.get(id);
            if (entry && entry.openOutput) {
                entry.openOutput();
            }
        }),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.pause', (item) => {
            const entry = commandFor(item);
            if (entry) {
                new ActivityHandle(STORE, entry).pause();
            }
        }),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.resume', (item) => {
            const entry = commandFor(item);
            if (entry) {
                new ActivityHandle(STORE, entry).resume();
            }
        }),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.cancel', async (item) => {
            const entry = commandFor(item);
            if (entry) {
                new ActivityHandle(STORE, entry).cancel();
            }
        }),
        vscode.commands.registerCommand('extension.deploy.reloaded.activities.retry', async (item) => {
            const entry = commandFor(item);
            if (entry && !STORE.isActive(entry)) {
                await Promise.resolve(entry.retry());
            }
        })
    );
}
