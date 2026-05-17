import MusicSheet from "../music-sheet";
import AppConfig from "@shared/app-config/renderer";
import { AuthType, createClient } from "webdav";
import { toast } from "react-toastify";
import { i18n } from "@/shared/i18n/renderer";

const GC_TTL = 10 * 24 * 60 * 60 * 1000; // 10天

/**
 * 恢复
 * @param data 数据
 * @param overwrite 是否覆写歌单
 */
async function resume(data: string | Record<string, any>, overwrite?: boolean) {
    const dataObj = typeof data === "string" ? JSON.parse(data) : data;

    // 获取所有本地歌单（包括已经被软删除的墓碑歌单），才能正确进行时间戳比对
    const localAllSheets = await MusicSheet.frontend.exportAllSheetDetails();
    const remoteAllSheets: IMusic.IMusicSheetItem[] = dataObj.musicSheets || [];
    const now = Date.now();

    // 【前置防复活清理】 (只有非覆写模式执行)
    if (!overwrite) {
        for (const localSheet of localAllSheets) {
            if (localSheet.id === MusicSheet.defaultSheet.id) continue;

            const remoteSheet = remoteAllSheets.find(r => r.id === localSheet.id);

            if (!remoteSheet) {
                // 云端完全不存在该歌单
                if ((localSheet._updatedAt ?? 0) < now - GC_TTL && localSheet._synced === true) {
                    // 判定为云端已 GC 的墓碑，彻底物理删除
                    await MusicSheet.frontend.physicalRemoveSheet(localSheet.id);
                }
            } else {
                // 歌单存在，检查歌曲
                const remoteSongs = remoteSheet.musicList || [];
                let songRemoved = false;
                const newLocalSongs = (localSheet.musicList || []).filter(localSong => {
                    const inRemote = remoteSongs.some(r => r.id === localSong.id && r.platform === localSong.platform);
                    if (!inRemote && (localSong._updatedAt ?? 0) < now - GC_TTL && localSong._synced === true) {
                        songRemoved = true;
                        return false; // 物理删除该歌曲
                    }
                    return true;
                });

                if (songRemoved) {
                    await MusicSheet.frontend.physicalUpdateSheetMusicList(localSheet.id, newLocalSongs);
                }
            }
        }
    }

    // 重新获取清理后的本地数据
    const cleanLocalAllSheets = await MusicSheet.frontend.exportAllSheetDetails();

    // 【LWW 合并】
    for (const remoteSheet of remoteAllSheets) {
        // 特殊处理默认歌单
        if (remoteSheet.id === MusicSheet.defaultSheet.id) {
            if (overwrite) {
                await MusicSheet.frontend.clearSheet(MusicSheet.defaultSheet.id);
            }
            await MusicSheet.frontend.addMusicToFavorite(remoteSheet.musicList);
            continue;
        }

        // 查找本地是否存在同 ID 歌单
        const localSheet = cleanLocalAllSheets.find(s => s.id === remoteSheet.id);
        const remoteTime = remoteSheet._updatedAt ?? 0;
        const localTime = localSheet ? (localSheet._updatedAt ?? 0) : 0;

        if (localSheet) {
            // LWW (Last Write Wins) 策略
            if (remoteTime > localTime || overwrite) {
                if (remoteSheet._isDeleted) {
                    if (!localSheet._isDeleted) {
                        await MusicSheet.frontend.removeSheet(localSheet.id);
                    }
                } else {
                    // 更新歌单元数据
                    await MusicSheet.frontend.updateSheet(localSheet.id, {
                        _isDeleted: false,
                        title: remoteSheet.title,
                        artwork: remoteSheet.artwork,
                        _updatedAt: remoteTime,
                    });

                    // 合并歌曲列表 LWW
                    const mergedSongsMap = new Map();

                    // 先放本地的
                    (localSheet.musicList || []).forEach(ls => {
                        mergedSongsMap.set(`${ls.platform}@${ls.id}`, ls);
                    });

                    // 再用云端的比对
                    (remoteSheet.musicList || []).forEach(rs => {
                        const key = `${rs.platform}@${rs.id}`;
                        const ls = mergedSongsMap.get(key);
                        const rsTime = rs._updatedAt ?? 0;
                        const lsTime = ls ? (ls._updatedAt ?? 0) : 0;
                        if (!ls || rsTime > lsTime || overwrite) {
                            mergedSongsMap.set(key, rs);
                        }
                    });

                    const mergedSongs = Array.from(mergedSongsMap.values());

                    // 物理替换合并后的歌曲列表
                    await MusicSheet.frontend.physicalUpdateSheetMusicList(localSheet.id, mergedSongs);
                    // 强制同步最终时间戳
                    await MusicSheet.frontend.updateSheet(localSheet.id, {
                        _updatedAt: remoteTime,
                    });
                }
            }
        } else {
            // 本地不存在该歌单
            if (!remoteSheet._isDeleted) {
                // 新建歌单
                const newSheet = await MusicSheet.frontend.addSheet(remoteSheet.title);
                await MusicSheet.frontend.updateSheet(newSheet.id, {
                    id: remoteSheet.id,
                    _updatedAt: remoteTime,
                });
                await MusicSheet.frontend.physicalUpdateSheetMusicList(remoteSheet.id, remoteSheet.musicList || []);
                await MusicSheet.frontend.updateSheet(remoteSheet.id, {
                    _updatedAt: remoteTime,
                });
            }
        }
    }

    // 覆写模式下，删除本地存在但云端不存在的活跃歌单
    if (overwrite) {
        const cloudSheetIds = new Set(remoteAllSheets.map(s => s.id));
        const finalLocalSheets = await MusicSheet.frontend.exportAllSheetDetails();
        for (const sheet of finalLocalSheets) {
            if (sheet.id !== MusicSheet.defaultSheet.id && !sheet._isDeleted && !cloudSheetIds.has(sheet.id)) {
                await MusicSheet.frontend.removeSheet(sheet.id);
            }
        }
    }

    // 【本地 GC 清理】
    const postMergeLocalSheets = await MusicSheet.frontend.exportAllSheetDetails();
    for (const sheet of postMergeLocalSheets) {
        if (sheet.id === MusicSheet.defaultSheet.id) continue;

        if (sheet._isDeleted && (sheet._updatedAt ?? 0) < now - GC_TTL) {
            // 彻底物理删除过期歌单墓碑
            await MusicSheet.frontend.physicalRemoveSheet(sheet.id);
        } else {
            // 彻底物理删除过期歌曲墓碑
            const cleanSongs = (sheet.musicList || []).filter(song => {
                if (song._isDeleted && (song._updatedAt ?? 0) < now - GC_TTL) {
                    return false;
                }
                return true;
            });
            if (cleanSongs.length !== (sheet.musicList || []).length) {
                await MusicSheet.frontend.physicalUpdateSheetMusicList(sheet.id, cleanSongs);
            }
        }
    }
}

/**
 * 自动同步Webdav备份
 */
async function backupLocalToRemote() {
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
            await MusicSheet.frontend.markAllSynced();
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

            let hasUploaded = false;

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

                    const beforeSheetDetails = await MusicSheet.frontend.exportAllSheetDetails();
                    const cleanBeforeSheetDetails = beforeSheetDetails.map(sheet => {
                        const { _synced, ...restSheet } = sheet;
                        const cleanMusicList = (restSheet.musicList || []).map(song => {
                            const { _synced, ...restSong } = song;
                            return restSong;
                        });
                        return { ...restSheet, musicList: cleanMusicList };
                    });
                    const beforeBackup = JSON.stringify({ musicSheets: cleanBeforeSheetDetails });

                    await resume(
                        backupData as string,
                        AppConfig.getConfig("backup.resumeBehavior") === "overwrite",
                    );

                    const afterSheetDetails = await MusicSheet.frontend.exportAllSheetDetails();
                    const cleanAfterSheetDetails = afterSheetDetails.map(sheet => {
                        const { _synced, ...restSheet } = sheet;
                        const cleanMusicList = (restSheet.musicList || []).map(song => {
                            const { _synced, ...restSong } = song;
                            return restSong;
                        });
                        return { ...restSheet, musicList: cleanMusicList };
                    });
                    const afterBackup = JSON.stringify({ musicSheets: cleanAfterSheetDetails });

                    if (beforeBackup !== afterBackup) {
                        await backupLocalToRemote();
                        hasUploaded = true;

                        const newBackupFileStat = await client.stat("/MusicFree/MusicFreeBackup.json") as any;
                        const newBackupTimestamp = (new Date(newBackupFileStat.lastmod)).getTime();
                        AppConfig.setConfig({
                            "backup.webdav.lastSyncTimestamp": newBackupTimestamp,
                        });
                    } else {
                        AppConfig.setConfig({
                            "backup.webdav.lastSyncTimestamp": backupTimestamp,
                        });
                        // 恢复 _synced 状态
                        await MusicSheet.frontend.markAllSynced();
                    }
                }
            }
            // 如果需要更新远程数据，则调用同步备份函数
            if (updateRemote && !hasUploaded) {
                await backupLocalToRemote();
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
