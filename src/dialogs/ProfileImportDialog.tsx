/**
 * Profiles between computers: "Export…" writes a profile to a file, "Import profile" reads one
 * into a new profile. Before importing, the dialog shows which local mod files were found on
 * this computer and which ones still have to be copied over (with their old place and size).
 * Mounted once in App; opened with openProfileImport() from the profile editor, Settings or
 * by dropping an exported file on the window.
 */
import {useRef, useState} from "react";
import {t} from "i18next";
import {Alert, Button, Checkbox, Flex, Input, message, Modal, Progress, Tag, Tooltip, Typography} from "antd";
import {FileSearchOutlined, FolderOpenOutlined, ReloadOutlined} from "@ant-design/icons";
import {open as openFileDialog, save} from "@tauri-apps/plugin-dialog";
import {readTextFile, writeTextFile} from "@tauri-apps/plugin-fs";
import {downloadDir, join} from "@tauri-apps/api/path";
import {emitEvent, emitVoidEvent, useEventListener} from "@/events";
import {logActivity} from "@/services/ActivityLog";
import {IoC} from "@/core/IoC";
import {ProfileService} from "@/services/ProfileService";
import {BuildInfo} from "@/buildInfo";
import {formatBytes} from "@/services/Downloads";
import {FileFinder} from "@/services/MintImport";
import {
    buildPortableProfile,
    exportFileName,
    freeProfileName,
    type ImportItem,
    type ImportPlan,
    parsePortableProfile,
    planProfileImport,
    PROFILE_NAME_MAX,
    type ProfileImportResult,
    runProfileImport,
    summarizePlan,
} from "@/services/ProfileTransfer";

/** Opens the import dialog; pass the file when it was already picked or dropped. */
export async function openProfileImport(file?: { path?: string; text?: string }) {
    await emitEvent('profile-import-open', file ?? {});
}

/** Save a profile (by name, of the game in use) to a file the user picks */
export async function exportProfileToFile(profileName: string): Promise<boolean> {
    try {
        const service = await IoC.get(ProfileService);
        const profile = await service.getProfileByName(profileName);
        if (!profile?.id) {
            message.error(t("Profile not found"));
            return false;
        }
        let defaultPath = exportFileName(profileName);
        try {
            defaultPath = await join(await downloadDir(), defaultPath);
        } catch {
            // no Downloads folder: let the dialog pick its own
        }
        const target = await save({
            title: t("profileTransfer.exportTitle", {name: profileName}),
            defaultPath,
            filters: [{name: t("profileTransfer.fileType"), extensions: ["json"]}],
        });
        if (!target) return false;
        const data = await buildPortableProfile(profile.id, BuildInfo.label);
        await writeTextFile(target, JSON.stringify(data, null, 2) + "\n");
        const local = data.mods.filter(m => m.file).length;
        message.success(t("profileTransfer.exported", {name: profileName, count: data.mods.length}));
        if (local > 0) message.info(t("profileTransfer.exportedLocal", {count: local}), 6);
        await logActivity('success', t("profileTransfer.exported", {name: profileName, count: data.mods.length}), target, 'profile');
        return true;
    } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        message.error(t("profileTransfer.exportFailed", {reason}));
        await logActivity('error', t("profileTransfer.exportFailed", {reason}), profileName, 'profile');
        return false;
    }
}

function readError(e: unknown): string {
    const text = e instanceof Error ? e.message : String(e);
    if (text.includes("not-profile")) return t("profileTransfer.notProfile");
    if (text.includes("newer-version")) return t("profileTransfer.newerVersion");
    return t("profileTransfer.readFailed", {reason: text});
}

function ResultList({title, items, type}: { title: string; items: string[]; type: "danger" | "warning" | "success" }) {
    if (items.length === 0) return null;
    return (
        <Flex vertical gap={2}>
            <Typography.Text strong type={type}>{title}</Typography.Text>
            <div style={{maxHeight: 140, overflowY: "auto", fontFamily: "monospace", fontSize: 12, paddingLeft: 8}}>
                {items.map((item, i) => <div key={i} style={{wordBreak: "break-all"}}>{item}</div>)}
            </div>
        </Flex>
    );
}

const STATE_ORDER: Record<string, number> = {missing: 0, download: 1, foundElsewhere: 2, found: 3};

/** One local mod in the preview */
function LocalFileRow({item}: { item: ImportItem }) {
    const file = item.mod.file!;
    const tag = item.notModFile
        ? <Tooltip title={t("profileTransfer.notModFileTip")}><Tag color="default" style={{marginInlineEnd: 0}}>{t("profileTransfer.notModFile")}</Tag></Tooltip>
        : item.state === "missing"
        ? <Tag color="red" style={{marginInlineEnd: 0}}>{t("profileTransfer.stateMissing")}</Tag>
        : item.state === "download"
        ? <Tag color="purple" style={{marginInlineEnd: 0}}>{t("profileTransfer.stateDownload")}</Tag>
        : item.state === "foundElsewhere"
            ? <Tag color="blue" style={{marginInlineEnd: 0}}>{t("profileTransfer.stateElsewhere")}</Tag>
            : <Tag color="green" style={{marginInlineEnd: 0}}>{t("profileTransfer.stateFound")}</Tag>;
    return (
        <Flex vertical gap={1} data-import-file={file.name}
              style={{padding: "5px 8px", borderRadius: 6, background: "var(--ant-color-fill-quaternary, rgba(127,127,127,0.06))"}}>
            <Flex gap={6} align="center" wrap>
                {tag}
                <Typography.Text strong>{file.name}</Typography.Text>
                {file.size > 0 && <Typography.Text type="secondary" style={{fontSize: 12}}>{formatBytes(file.size)}</Typography.Text>}
                {item.folderPath && <Tag style={{marginInlineEnd: 0}}>{item.folderPath}</Tag>}
                {item.mod.pakHub && item.state !== "download" &&
                    <Tooltip title={t(item.site ? "profileTransfer.pakHubTip" : "profileTransfer.pakHubUnknownSite")}>
                        <Tag color="purple" style={{marginInlineEnd: 0}}>Pak Hub</Tag>
                    </Tooltip>}
                {item.sizeDiffers &&
                    <Tooltip title={t("profileTransfer.sizeDiffersTip")}>
                        <Tag color="orange" style={{marginInlineEnd: 0}}>{t("profileTransfer.sizeDiffers")}</Tag>
                    </Tooltip>}
            </Flex>
            {item.state === "missing" && !item.notModFile
                ? <Typography.Text type="secondary" style={{fontFamily: "monospace", fontSize: 12, wordBreak: "break-all"}}
                                   copyable={{text: file.path, tooltips: [t("missingLocal.copyPath"), t("missingLocal.copied")]}}>
                    {t("profileTransfer.wasAt", {path: file.path})}
                </Typography.Text>
                : item.state === "download"
                    ? <Typography.Text type="secondary" style={{fontSize: 12, wordBreak: "break-all"}}>
                        {t("profileTransfer.willDownload", {site: item.site?.name ?? "Pak Hub", post: item.mod.pakHub?.slug ?? ""})}
                    </Typography.Text>
                    : item.state === "foundElsewhere" &&
                    <Typography.Text type="secondary" style={{fontFamily: "monospace", fontSize: 12, wordBreak: "break-all"}}>
                        {t("profileTransfer.foundAt", {path: item.path})}
                    </Typography.Text>}
        </Flex>
    );
}

export function ProfileImportDialog() {
    const [open, setOpen] = useState(false);
    const [filePath, setFilePath] = useState("");
    const [plan, setPlan] = useState<ImportPlan | null>(null);
    const [name, setName] = useState("");
    const [lookIn, setLookIn] = useState<string[]>([]);
    const [addMissing, setAddMissing] = useState(true);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState("");
    const [running, setRunning] = useState(false);
    const [progress, setProgress] = useState({done: 0, total: 0, label: ""});
    const [result, setResult] = useState<ProfileImportResult | null>(null);
    const [taken, setTaken] = useState<string[]>([]);
    const stopRef = useRef(false);
    /** Only the latest check's answer is shown (picking another file while one runs) */
    const planRun = useRef(0);

    const replan = async (base: ImportPlan["data"], folders: string[]) => {
        const run = ++planRun.current;
        setChecking(true);
        try {
            // a new search each time: files may have been copied in since
            const next = await planProfileImport(base, folders, new FileFinder());
            if (run === planRun.current) setPlan(next);
        } catch (e) {
            if (run === planRun.current) setError(readError(e));
        } finally {
            if (run === planRun.current) setChecking(false);
        }
    };

    const loadFile = async (path: string, text?: string) => {
        setError("");
        setResult(null);
        setPlan(null);
        setFilePath(path);
        setLookIn([]);
        try {
            const data = parsePortableProfile(text ?? await readTextFile(path));
            const names = await (await IoC.get(ProfileService)).getProfileList().catch(() => [] as string[]);
            setTaken(names);
            setName(freeProfileName(data.profile.name, names));
            await replan(data, []);
        } catch (e) {
            setError(readError(e));
        }
    };

    const chooseFile = async () => {
        let defaultPath: string | undefined;
        try {
            defaultPath = await downloadDir();
        } catch {
            defaultPath = undefined;
        }
        const picked = await openFileDialog({
            title: t("profileTransfer.chooseTitle"),
            multiple: false,
            directory: false,
            defaultPath,
            filters: [{name: t("profileTransfer.fileType"), extensions: ["json"]}],
        });
        if (!picked || Array.isArray(picked)) return;
        await loadFile(picked);
    };

    const chooseFolder = async () => {
        if (!plan) return;
        const picked = await openFileDialog({
            title: t("profileTransfer.lookInTitle"),
            multiple: false,
            directory: true,
        });
        if (!picked || Array.isArray(picked)) return;
        const next = [...new Set([...lookIn, picked])];
        setLookIn(next);
        await replan(plan.data, next);
    };

    useEventListener('profile-import-open', async (file) => {
        if (running) {
            setOpen(true);
            return;
        }
        setFilePath("");
        setPlan(null);
        setError("");
        setResult(null);
        setOpen(true);
        if (file?.text != null || file?.path) {
            await loadFile(file.path ?? "", file.text);
        }
    });

    const onClose = () => setOpen(false);

    const start = async () => {
        if (!plan) return;
        stopRef.current = false;
        setRunning(true);
        setResult(null);
        setError("");
        try {
            const r = await runProfileImport(plan, {name, addMissing},
                (done, total, label) => setProgress({done, total, label}),
                () => stopRef.current);
            setResult(r);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setRunning(false);
            await emitVoidEvent('profile-list-changed');
        }
    };

    const close = () => {
        if (running) {
            stopRef.current = true;
            return;
        }
        onClose();
    };

    const switchTo = async () => {
        if (!result) return;
        await emitEvent('profile-switch-request', {name: result.profileName});
        onClose();
    };

    const summary = plan ? summarizePlan(plan) : null;
    const localItems = (plan?.items ?? [])
        .filter(i => i.mod.file)
        .sort((a, b) => (STATE_ORDER[a.state] ?? 3) - (STATE_ORDER[b.state] ?? 3));
    const trimmed = name.trim();
    const nameTaken = !!trimmed && taken.includes(trimmed);
    const canImport = !!plan && !plan.otherGame && plan.items.length > 0 && !!trimmed && !nameTaken
        && trimmed.length <= PROFILE_NAME_MAX && !checking;
    const willAdd = summary ? summary.total - summary.ignored - (addMissing ? 0 : summary.missing) : 0;

    return (
        <Modal open={open}
               title={t("profileTransfer.importTitle")}
               width={700}
               zIndex={1100}
               onCancel={close}
               maskClosable={false}
               destroyOnHidden
               footer={result
                   ? <Flex gap={8} justify="flex-end">
                       <Button onClick={onClose}>{t("log.close")}</Button>
                       {result.profileId != null &&
                           <Button type="primary" onClick={() => void switchTo()}>{t("profileTransfer.switchTo", {name: result.profileName})}</Button>}
                   </Flex>
                   : running
                       ? <Button danger onClick={() => (stopRef.current = true)}>{t("mintImport.stop")}</Button>
                       : <Flex gap={8} justify="flex-end">
                           <Button onClick={onClose}>{t("Cancel")}</Button>
                           <Button type="primary" disabled={!canImport} onClick={() => void start()}>
                               {plan ? t("profileTransfer.import", {count: willAdd}) : t("profileTransfer.importNone")}
                           </Button>
                       </Flex>}>
            <Flex vertical gap={12}>
                <Typography.Paragraph type="secondary" style={{fontSize: 13, marginBottom: 0}}>
                    {t("profileTransfer.hint")}
                </Typography.Paragraph>

                <Flex gap={8} align="center">
                    <Button icon={<FileSearchOutlined/>} onClick={() => void chooseFile()} disabled={running}>
                        {t(filePath || plan ? "mintImport.chooseOther" : "profileTransfer.choose")}
                    </Button>
                    {filePath && <Typography.Text type="secondary" style={{fontSize: 12, wordBreak: "break-all"}}>{filePath}</Typography.Text>}
                </Flex>
                {error && <Alert type="error" showIcon message={error}/>}

                {plan && summary && !result && (
                    <>
                        {(plan.data.app || plan.data.exportedAt) &&
                            <Typography.Text type="secondary" style={{fontSize: 12}}>
                                {t("profileTransfer.from", {
                                    name: plan.data.profile.name || "?",
                                    app: plan.data.app || "MINTCAT",
                                    when: plan.data.exportedAt ? new Date(plan.data.exportedAt).toLocaleString() : "?",
                                })}
                            </Typography.Text>}
                        {plan.otherGame &&
                            <Alert type="error" showIcon message={t("profileTransfer.otherGame", {game: plan.otherGame})}/>}

                        <Flex vertical gap={2}>
                            <Input addonBefore={t("profileTransfer.newName")} value={name} maxLength={PROFILE_NAME_MAX}
                                   disabled={running} autoComplete="off" status={nameTaken || !trimmed ? "error" : undefined}
                                   onChange={(e) => setName(e.target.value)}/>
                            {nameTaken && <Typography.Text type="danger" style={{fontSize: 12}}>{t("Profile Already Exists")}</Typography.Text>}
                        </Flex>

                        <Flex gap={6} wrap>
                            <Tag>{t("profileTransfer.countTotal", {count: summary.total})}</Tag>
                            {summary.known > 0 && <Tooltip title={t("profileTransfer.countKnownTip")}><Tag color="green">{t("profileTransfer.countKnown", {count: summary.known})}</Tag></Tooltip>}
                            {summary.online > 0 && <Tooltip title={t("profileTransfer.countOnlineTip")}><Tag color="blue">{t("profileTransfer.countOnline", {count: summary.online})}</Tag></Tooltip>}
                            {summary.found > 0 && <Tag color="green">{t("profileTransfer.countFound", {count: summary.found})}</Tag>}
                            {summary.download > 0 && <Tag color="purple">{t("profileTransfer.countDownload", {count: summary.download})}</Tag>}
                            {summary.missing > 0 && <Tag color="red">{t("profileTransfer.countMissing", {count: summary.missing})}</Tag>}
                            {summary.ignored > 0 && <Tooltip title={t("profileTransfer.notModFileTip")}><Tag>{t("profileTransfer.countIgnored", {count: summary.ignored})}</Tag></Tooltip>}
                        </Flex>

                        {localItems.length > 0 && (
                            <Flex vertical gap={6}>
                                <Flex gap={8} align="center" justify="space-between" wrap>
                                    <Typography.Text strong>{t("profileTransfer.localFiles", {count: localItems.length})}</Typography.Text>
                                    <Flex gap={6}>
                                        <Tooltip title={t("profileTransfer.lookInTip")}>
                                            <Button size="small" icon={<FolderOpenOutlined/>} disabled={running || checking}
                                                    onClick={() => void chooseFolder()}>{t("profileTransfer.lookIn")}</Button>
                                        </Tooltip>
                                        <Tooltip title={t("profileTransfer.recheckTip")}>
                                            <Button size="small" icon={<ReloadOutlined/>} loading={checking} disabled={running}
                                                    onClick={() => void replan(plan.data, lookIn)}>{t("missingLocal.rescan")}</Button>
                                        </Tooltip>
                                    </Flex>
                                </Flex>
                                {summary.missing > 0 &&
                                    <Alert type="warning" showIcon message={t("profileTransfer.missingHelp", {count: summary.missing})}/>}
                                {summary.newSites.length > 0 &&
                                    <Alert type="info" showIcon message={t("profileTransfer.newSites", {sites: summary.newSites.join(", ")})}/>}
                                {lookIn.length > 0 &&
                                    <Typography.Text type="secondary" style={{fontSize: 12, wordBreak: "break-all"}}>
                                        {t("profileTransfer.lookedIn", {folders: lookIn.join(", ")})}
                                    </Typography.Text>}
                                <div style={{maxHeight: 260, overflowY: "auto", paddingRight: 4}}>
                                    <Flex vertical gap={5}>
                                        {localItems.map((item, i) => <LocalFileRow key={i} item={item}/>)}
                                    </Flex>
                                </div>
                                {summary.missing + summary.download > 0 &&
                                    <Checkbox checked={addMissing} disabled={running} onChange={(e) => setAddMissing(e.target.checked)}>
                                        {t("profileTransfer.addMissing")}
                                    </Checkbox>}
                            </Flex>
                        )}
                    </>
                )}

                {running && (
                    <Flex vertical gap={4}>
                        <Progress percent={progress.total ? Math.round(progress.done / progress.total * 100) : 0}
                                  format={() => `${progress.done} / ${progress.total}`}/>
                        <Typography.Text type="secondary" style={{fontSize: 12}} ellipsis>{progress.label}</Typography.Text>
                    </Flex>
                )}

                {result && (
                    <Flex vertical gap={10}>
                        <Alert type={result.failed.length + result.brokenLinks.length + result.skipped.length + result.downloadFailed.length ? "warning" : "success"}
                               showIcon
                               message={t("profileTransfer.summary", {
                                   name: result.profileName, added: result.added, linked: result.linked,
                                   missing: result.missingAdded.length + result.skipped.length,
                                   problems: result.failed.length + result.brokenLinks.length,
                               })}
                               description={result.stopped ? t("profileTransfer.stopped")
                                   : (summary?.online ?? 0) > 0 ? t("profileTransfer.downloadLater") : undefined}/>
                        <ResultList title={t("profileTransfer.downloaded", {count: result.downloaded.length})}
                                    items={result.downloaded} type="success"/>
                        <ResultList title={t("profileTransfer.downloadFailed", {count: result.downloadFailed.length})}
                                    items={result.downloadFailed.map(f => `${f.item} — ${f.reason}`)} type="danger"/>
                        <ResultList title={t("profileTransfer.missingAdded", {count: result.missingAdded.length})}
                                    items={result.missingAdded} type="warning"/>
                        <ResultList title={t("profileTransfer.skipped", {count: result.skipped.length})}
                                    items={result.skipped} type="danger"/>
                        <ResultList title={t("profileTransfer.ignored", {count: result.ignored.length})}
                                    items={result.ignored} type="warning"/>
                        <ResultList title={t("profileTransfer.brokenLinks", {count: result.brokenLinks.length})}
                                    items={result.brokenLinks} type="danger"/>
                        <ResultList title={t("mintImport.failedItems", {count: result.failed.length})}
                                    items={result.failed.map(f => `${f.item} — ${f.reason}`)} type="danger"/>
                    </Flex>
                )}
            </Flex>
        </Modal>
    );
}
