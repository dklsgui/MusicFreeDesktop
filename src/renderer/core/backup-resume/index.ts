import MusicSheet from "../music-sheet";
import AppConfig from "@shared/app-config/renderer";
import { AuthType, createClient } from "webdav";
import { toast } from "react-toastify";
import { i18n } from "@/shared/i18n/renderer";

/**
 * 恢复
 * @param data 数据
 * @param overwrite 是否覆写歌单
 */
async function resume(data: string | Record<string, any>, overwrite?: boolean) {
    const dataObj = typeof data === "string" ? JSON.parse(data) : data;

    // 获取所有本地歌单（包括已经被软删除的墓碑歌单），才能正确进行时间戳比对
    // 注意：需要直接从数据库或未过滤的方法获取。但由于目前前端 API 过滤了，我们通过导出接口获取完整的包含墓碑的数据
    const localAllSheets = await MusicSheet.frontend.exportAllSheetDetails();
    const remoteAllSheets: IMusic.IMusicSheetItem[] = dataObj.musicSheets;

    for (const remoteSheet of remoteAllSheets) {
        // 特殊处理默认歌单
        if (remoteSheet.id === MusicSheet.defaultSheet.id) {
            if (overwrite) {
                await MusicSheet.frontend.clearSheet(MusicSheet.defaultSheet.id);
            }
            await MusicSheet.frontend.addMusicToFavorite(remoteSheet.musicList);
            continue;
        }

        // 查找本地是否存在同名歌单（旧版兼容：为了保证多端合并的一致性，优先根据 title 匹配）
        // 如果存在同名的，则认为它们是同一个歌单
        const localSheet = localAllSheets.find(s => s.title === remoteSheet.title && s.id !== MusicSheet.defaultSheet.id);
        const remoteTime = remoteSheet._updatedAt ?? 0;
        const localTime = localSheet ? (localSheet._updatedAt ?? 0) : 0;

        if (localSheet) {
            // LWW (Last Write Wins) 策略：云端更新时间 > 本地更新时间，或者处于覆写模式
            if (remoteTime > localTime || overwrite) {
                if (remoteSheet._isDeleted) {
                    // 云端已删除，本地也执行删除
                    if (!localSheet._isDeleted) {
                        await MusicSheet.frontend.removeSheet(localSheet.id);
                    }
                } else {
                    // 云端未删除，更新本地内容
                    if (localSheet._isDeleted) {
                        // 如果本地已经软删除，但云端被重新激活或更新，需要恢复（修改 isDeleted 状态）
                        // 由于目前 frontend API 没有直接提供 un-delete，我们可以直接 updateSheet
                        await MusicSheet.frontend.updateSheet(localSheet.id, {
                            _isDeleted: false,
                            title: remoteSheet.title,
                            artwork: remoteSheet.artwork,
                            _updatedAt: remoteTime,
                        });
                    } else {
                        await MusicSheet.frontend.updateSheet(localSheet.id, {
                            title: remoteSheet.title,
                            artwork: remoteSheet.artwork,
                            _updatedAt: remoteTime,
                        });
                    }

                    // 替换歌曲列表
                    await MusicSheet.frontend.clearSheet(localSheet.id);
                    await MusicSheet.frontend.addMusicToSheet(remoteSheet.musicList, localSheet.id);

                    // 再次强制同步时间戳（因为 addMusicToSheet 可能会覆盖 _updatedAt）
                    await MusicSheet.frontend.updateSheet(localSheet.id, {
                        _updatedAt: remoteTime,
                    });
                }
            }
        } else {
            // 本地不存在该歌单
            if (!remoteSheet._isDeleted) {
                // 新建歌单并添加歌曲
                const newSheet = await MusicSheet.frontend.addSheet(remoteSheet.title);
                // 强制同步时间戳
                await MusicSheet.frontend.updateSheet(newSheet.id, {
                    _updatedAt: remoteTime,
                });
                await MusicSheet.frontend.addMusicToSheet(remoteSheet.musicList, newSheet.id);
            }
        }
    }

    // 覆写模式下，删除本地存在但云端不存在的额外活跃歌单
    if (overwrite) {
        const cloudSheetTitles = new Set(remoteAllSheets.map(s => s.title));
        for (const sheet of localAllSheets) {
            if (sheet.id !== MusicSheet.defaultSheet.id && !sheet._isDeleted && !cloudSheetTitles.has(sheet.title)) {
                await MusicSheet.frontend.removeSheet(sheet.id);
            }
        }
    }
}

/**
 * 自动同步Webdav备份
 */
async function syncBackup() {
    const url = AppConfig.getConfig("backup.webdav.url");
    const username = AppConfig.getConfig("backup.webdav.username");
    const password = AppConfig.getConfig("backup.webdav.password");

    try {
        if (!AppConfig.getConfig("backup.webdav.autoSync")) {
            return;
        }

        if (
            url && username && password
        ) {
            const client = createClient(url, {
                authType: AuthType.Password,
                username: username,
                password: password,
            });
            const sheetDetails =
                await MusicSheet.frontend.exportAllSheetDetails();
            const backUp = JSON.stringify(
                {
                    musicSheets: sheetDetails,
                },
                undefined,
                0,
            );
            if (!(await client.exists("/MusicFree"))) {
                await client.createDirectory("/MusicFree");
            }
            // 临时文件
            await client.putFileContents(
                "/MusicFree/MusicFreeBackup.json",
                backUp,
                {
                    overwrite: true,
                },
            );
            toast.success(i18n.t("settings.backup.webdav_backup_auto_sync_success"));
        } else {
            toast.error(i18n.t("settings.backup.webdav_data_not_complete"));
        }
    } catch (e) {
        toast.error(
            i18n.t("settings.backup.webdav_backup_auto_sync_fail", {
                reason: e?.message,
            }),
        );
    }
}

let isSyncing = false;

/**
 * 自动同步webdav备份数据
 * @param updateRemote 是否更新远程备份数据
 */
async function autoSyncBackup(updateRemote: boolean) {
    if (isSyncing) return;

    const url = AppConfig.getConfig("backup.webdav.url");
    const username = AppConfig.getConfig("backup.webdav.username");
    const password = AppConfig.getConfig("backup.webdav.password");

    if (url && username && password && AppConfig.getConfig("backup.webdav.autoSync")) {
        isSyncing = true;
        try {
            const client = createClient(url, {
                authType: AuthType.Password,
                username: username,
                password: password,
            });
            const backupFileExists = await client.exists("/MusicFree/MusicFreeBackup.json");
            // 如果远程无备份文件，也不更新远程文件，则直接结束
            if (!backupFileExists && !updateRemote) {
                return;
            }

            // 如果远程文件存在，则判断是否需要更新本地数据
            // 如果本地有备份数据，且远程备份数据更新时间戳大于本地备份数据更新时间戳，则需要更新本地数据
            if (backupFileExists) {
                // 查看备份文件更新时间戳
                const backupFileStat = await client.stat("/MusicFree/MusicFreeBackup.json") as any;
                const backupTimestamp = (new Date(backupFileStat.lastmod)).getTime();
                const lastSyncTimestamp = AppConfig.getConfig("backup.webdav.lastSyncTimestamp");
                if (lastSyncTimestamp < backupTimestamp) {
                    // 远程有更新，需要拉取远程数据进行合并
                    const backupData = await client.getFileContents("/MusicFree/MusicFreeBackup.json", {
                        format: "text",
                    });
                    await resume(
                        backupData as string,
                        AppConfig.getConfig("backup.resumeBehavior") === "overwrite",
                    );
                    // 更新本地备份数据更新时间戳
                    AppConfig.setConfig({
                        "backup.webdav.lastSyncTimestamp": backupTimestamp,
                    });
                }
            }
            // 如果需要更新远程数据，则调用同步备份函数
            if (updateRemote) {
                await syncBackup();
                // 更新本地备份数据更新时间戳
                const backupFileStat = await client.stat("/MusicFree/MusicFreeBackup.json") as any;
                const backupTimestamp = (new Date(backupFileStat.lastmod)).getTime();
                AppConfig.setConfig({
                    "backup.webdav.lastSyncTimestamp": backupTimestamp,
                });
            }
        } finally {
            isSyncing = false;
        }
    }
}

const BackupResume = {
    resume,
    autoSyncBackup,
};
export default BackupResume;
