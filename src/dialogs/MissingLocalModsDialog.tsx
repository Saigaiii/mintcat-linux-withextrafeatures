/**
 * Shown by "Clear missing local mods" before anything is removed: the local mods of this list
 * whose file isn't on the drive (checked just now), so you can cancel, locate a file instead,
 * or untick the ones to keep in the list.
 */
import {useEffect, useState} from "react";
import {t} from "i18next";
import {Alert, Button, Checkbox, Flex, message, Modal, Tag, Tooltip, Typography} from "antd";
import {CloudDownloadOutlined, FileSearchOutlined, ReloadOutlined} from "@ant-design/icons";
import type {MissingLocalMod} from "@/services/MissingLocalMods";
import {formatBytes} from "@/services/Downloads";

export interface MissingLocalModsDialogProps {
    /** null: closed */
    mods: MissingLocalMod[] | null;
    onClose: () => void;
    /** Look again (files may have been put back meanwhile) */
    onRescan: () => Promise<MissingLocalMod[]>;
    /** Pick the mod's file; resolves when done (found or not) */
    onLocate: (modId: number) => Promise<void>;
    /** Download a Pak Hub mod's file again; resolves when done (downloaded or not) */
    onDownload: (modId: number) => Promise<void>;
    /** Remove these from the list; resolves with how many were removed */
    onClear: (mods: MissingLocalMod[]) => Promise<number>;
}

export function MissingLocalModsDialog({mods, onClose, onRescan, onLocate, onDownload, onClear}: MissingLocalModsDialogProps) {
    const [list, setList] = useState<MissingLocalMod[]>([]);
    const [keep, setKeep] = useState<Set<number>>(new Set());
    /** What runs: a check, removing, or one mod's download / locate (nothing else can start meanwhile) */
    const [busy, setBusy] = useState<"" | "scan" | "clear" | `download:${number}` | `locate:${number}`>("");

    useEffect(() => {
        if (mods) {
            setList(mods);
            setKeep(new Set());
        }
    }, [mods]);

    /** quiet: after Locate or Download again, which say how that went themselves */
    const rescan = async (quiet = false) => {
        setBusy("scan");
        try {
            const next = await onRescan();
            setList(next);
            setKeep(prev => new Set([...prev].filter(id => next.some(m => m.modId === id))));
            if (next.length === 0) {
                if (!quiet) message.success(t("missingLocal.allBack"));
                onClose();
            }
        } catch (e) {
            console.error('[MissingLocalMods] check failed', e);
            message.error(t("missingLocal.checkFailed"));
        } finally {
            setBusy("");
        }
    };

    const locate = async (modId: number) => {
        setBusy(`locate:${modId}`);
        try {
            await onLocate(modId);
        } finally {
            setBusy("");
        }
        await rescan(true);
    };

    const download = async (modId: number) => {
        setBusy(`download:${modId}`);
        try {
            await onDownload(modId);
        } finally {
            setBusy("");
        }
        await rescan(true);
    };

    const picked = list.filter(m => !keep.has(m.modId));
    const clear = async () => {
        setBusy("clear");
        try {
            await onClear(picked);
            onClose();
        } catch (e) {
            console.error('[MissingLocalMods] not removed', e);
            message.error(t("missingLocal.clearFailed", {reason: e instanceof Error ? e.message : String(e)}));
        } finally {
            setBusy("");
        }
    };

    const toggle = (modId: number, remove: boolean) => {
        setKeep(prev => {
            const next = new Set(prev);
            if (remove) next.delete(modId);
            else next.add(modId);
            return next;
        });
    };
    const allPicked = picked.length === list.length;

    return (
        <Modal open={mods != null}
               title={t("missingLocal.title", {count: list.length})}
               width={680}
               onCancel={onClose}
               maskClosable={false}
               destroyOnHidden
               footer={
                   <Flex gap={8} justify="space-between">
                       <Tooltip title={t("missingLocal.rescanTip")}>
                           <Button icon={<ReloadOutlined/>} loading={busy === "scan"} disabled={!!busy && busy !== "scan"}
                                   onClick={() => void rescan()}>{t("missingLocal.rescan")}</Button>
                       </Tooltip>
                       <Flex gap={8}>
                           <Button onClick={onClose} disabled={busy === "clear"}>{t("Cancel")}</Button>
                           <Button type="primary" danger disabled={picked.length === 0 || (!!busy && busy !== "clear")}
                                   loading={busy === "clear"} onClick={() => void clear()}>
                               {t("missingLocal.clear", {count: picked.length})}
                           </Button>
                       </Flex>
                   </Flex>
               }>
            <Flex vertical gap={10}>
                <Typography.Paragraph style={{marginBottom: 0}}>{t("missingLocal.intro")}</Typography.Paragraph>
                <Alert type="info" showIcon message={t("missingLocal.safe")}/>
                <Checkbox checked={allPicked} indeterminate={picked.length > 0 && !allPicked}
                          onChange={(e) => setKeep(e.target.checked ? new Set() : new Set(list.map(m => m.modId)))}>
                    {t("missingLocal.pickAll")}
                </Checkbox>
                <div style={{maxHeight: 360, overflowY: "auto", paddingRight: 4}}>
                    <Flex vertical gap={6}>
                        {list.map(mod => (
                            <Flex key={mod.modId} gap={8} align="flex-start" data-missing-mod={mod.modId}
                                  style={{padding: "6px 8px", borderRadius: 6, background: "var(--ant-color-fill-quaternary, rgba(127,127,127,0.06))"}}>
                                <Checkbox checked={!keep.has(mod.modId)} style={{marginTop: 2}}
                                          aria-label={t("missingLocal.pickOne", {name: mod.name})}
                                          onChange={(e) => toggle(mod.modId, e.target.checked)}/>
                                <Flex vertical gap={2} style={{flex: 1, minWidth: 0}}>
                                    <Flex gap={6} align="center" wrap>
                                        <Typography.Text strong>{mod.name}</Typography.Text>
                                        {mod.folder && <Tag style={{marginInlineEnd: 0}}>{mod.folder}</Tag>}
                                        <Tag color={mod.enabled ? "green" : "default"} style={{marginInlineEnd: 0}}>
                                            {t(mod.enabled ? "missingLocal.on" : "missingLocal.off")}
                                        </Tag>
                                        {mod.size > 0 && <Typography.Text type="secondary" style={{fontSize: 12}}>{formatBytes(mod.size)}</Typography.Text>}
                                    </Flex>
                                    <Typography.Text type="secondary" copyable={{text: mod.path, tooltips: [t("missingLocal.copyPath"), t("missingLocal.copied")]}}
                                                     style={{fontFamily: "monospace", fontSize: 12, wordBreak: "break-all"}}>
                                        {mod.path || t("missingLocal.noPath")}
                                    </Typography.Text>
                                </Flex>
                                <Flex vertical gap={4}>
                                    {mod.pakHub &&
                                        <Tooltip title={t("missingLocal.downloadAgainTip", {site: mod.pakHub})}>
                                            <Button size="small" icon={<CloudDownloadOutlined/>} loading={busy === `download:${mod.modId}`}
                                                    disabled={!!busy && busy !== `download:${mod.modId}`}
                                                    onClick={() => void download(mod.modId)}>
                                                {t("missingLocal.downloadAgain")}
                                            </Button>
                                        </Tooltip>}
                                    <Button size="small" icon={<FileSearchOutlined/>} loading={busy === `locate:${mod.modId}`}
                                            disabled={!!busy && busy !== `locate:${mod.modId}`}
                                            onClick={() => void locate(mod.modId)}>
                                        {t("missingLocal.locate")}
                                    </Button>
                                </Flex>
                            </Flex>
                        ))}
                    </Flex>
                </div>
            </Flex>
        </Modal>
    );
}
