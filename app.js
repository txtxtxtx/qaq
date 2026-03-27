/**
 * ============================================================
 *  心情记录 App — 核心逻辑 (app.js)
 * ============================================================
 *
 *  功能概览
 *  --------
 *  1. 心情记录：7 种心情（超棒 / 开心 / 平静 / 一般 / 难过 / 生气 / 焦虑）
 *  2. 附件支持：拍照、选择图片、录像、选择视频、录音、选择音频
 *  3. 数据存储：全部使用 IndexedDB 本地持久化，无需服务器
 *  4. 统计分析：按"周 / 月 / 年"三个维度查看心情趋势与分布
 *  5. 数据导出：JSON 格式（含附件 Base64），可在其他设备导入恢复
 *  6. PWA 支持：可添加到手机主屏幕，体验接近原生 App
 *
 *  数据模型
 *  --------
 *  - records store: { id, date(ISO), mood, note, attachmentIds[] }
 *  - files   store: { id, type(image|video|audio), data(base64), fileName, size, recordId }
 *
 *  技术依赖
 *  --------
 *  - Chart.js 4.x（CDN）—— 统计图表
 *  - 浏览器原生 API：IndexedDB / MediaRecorder / getUserMedia / File API
 *
 *  浏览器兼容性
 *  ------------
 *  - Chrome / Edge 80+（推荐）
 *  - Safari 14+（录音可能使用 MP4 格式）
 *  - 拍照/录音等需要 HTTPS 或 localhost 环境
 * ============================================================
 */

(function () {
    'use strict';

    // ================================================================
    //  一、常量定义
    // ================================================================

    /** IndexedDB 数据库名称 */
    const DB_NAME = 'MoodDiaryDB';
    /** IndexedDB 数据库版本（修改结构时需递增） */
    const DB_VERSION = 1;
    /** IndexedDB 对象仓：存储心情记录 */
    const STORE_RECORDS = 'records';
    /** IndexedDB 对象仓：存储附件文件（Base64） */
    const STORE_FILES = 'files';

    /**
     * 心情类型映射表
     * key   —— 存储在数据库中的标识符
     * emoji —— 在 UI 中展示的表情
     * label —— 心情的中文描述
     * color —— 在统计图表中使用的颜色
     */
    const MOOD_MAP = {
        great:  { emoji: '😄', label: '超棒', color: '#fbbf24' },
        happy:  { emoji: '😊', label: '开心', color: '#34d399' },
        calm:   { emoji: '😌', label: '平静', color: '#60a5fa' },
        meh:    { emoji: '😐', label: '一般', color: '#a0aec0' },
        sad:    { emoji: '😢', label: '难过', color: '#818cf8' },
        angry:  { emoji: '😠', label: '生气', color: '#f87171' },
        anxious:{ emoji: '😰', label: '焦虑', color: '#fb923c' },
    };

    // ================================================================
    //  二、全局状态
    // ================================================================

    /** IndexedDB 数据库实例，在 init() 中初始化 */
    let db = null;

    /** 当前选择的心情（对应 MOOD_MAP 的 key），null 表示未选择 */
    let currentMood = null;

    /**
     * 当前记录的附件列表（尚未保存到数据库）
     * 每个元素：{ id, type('image'|'video'|'audio'), blob(Blob), previewUrl(string|null), fileName }
     * previewUrl 仅用于图片/视频的即时预览（blob: URL），保存后不再使用
     */
    let currentAttachments = [];

    /**
     * 录音状态对象
     * - active       : 是否正在录音
     * - cancelled    : 是否为用户主动取消（用于区分"停止录音"和"取消录音"）
     * - stream       : getUserMedia 返回的 MediaStream
     * - chunks       : 录音数据片段（MediaRecorder 产出）
     * - mediaRecorder: MediaRecorder 实例
     * - timer        : setInterval 返回的定时器 ID（用于显示录音时长）
     * - seconds      : 已录制的秒数
     */
    let recordingState = {
        active: false,
        cancelled: false,
        stream: null,
        chunks: [],
        mediaRecorder: null,
        timer: null,
        seconds: 0,
    };

    /** Chart.js 实例引用，切换统计维度时需要先销毁旧的再创建新的 */
    let chartInstance = null;

    /** 当前统计维度：'week' | 'month' | 'year' */
    let currentStatPeriod = 'week';

    /** 标记 init() 是否已经执行，防止重复初始化 */
    let initialized = false;

    // ================================================================
    //  三、IndexedDB 操作封装
    // ================================================================

    /**
     * 打开（或创建）IndexedDB 数据库
     * 如果是首次打开或版本号升级，会触发 onupgradeneeded 创建对象仓
     * @returns {Promise<IDBDatabase>}
     */
    function openDB() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            /* 数据库版本升级（或首次创建）时的 schema 迁移 */
            request.onupgradeneeded = (e) => {
                const database = e.target.result;

                // 创建 records 仓，以 id 为主键，并建立 date 索引用于按日期查询
                if (!database.objectStoreNames.contains(STORE_RECORDS)) {
                    const recordStore = database.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
                    recordStore.createIndex('date', 'date', { unique: false });
                }

                // 创建 files 仓，以 id 为主键
                if (!database.objectStoreNames.contains(STORE_FILES)) {
                    database.createObjectStore(STORE_FILES, { keyPath: 'id' });
                }
            };

            request.onsuccess = (e) => {
                db = e.target.result;
                resolve(db);
            };

            request.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * 向指定对象仓写入/更新一条记录
     * 使用 put（upsert 语义）：如果主键已存在则更新，否则插入
     * @param {string} storeName - 对象仓名称
     * @param {object} data      - 要存储的数据
     * @returns {Promise<void>}
     */
    function dbPut(storeName, data) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).put(data);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * 根据主键从指定对象仓读取一条记录
     * @param {string} storeName - 对象仓名称
     * @param {string} id        - 主键值
     * @returns {Promise<object|undefined>}
     */
    function dbGet(storeName, id) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const request = tx.objectStore(storeName).get(id);
            request.onsuccess = () => resolve(request.result);
            request.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * 根据主键从指定对象仓删除一条记录
     * @param {string} storeName - 对象仓名称
     * @param {string} id        - 主键值
     * @returns {Promise<void>}
     */
    function dbDelete(storeName, id) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).delete(id);
            tx.oncomplete = () => resolve();
            tx.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * 获取指定对象仓中的所有记录
     * @param {string} storeName - 对象仓名称
     * @returns {Promise<object[]>}
     */
    function dbGetAll(storeName) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const request = tx.objectStore(storeName).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = (e) => reject(e.target.error);
        });
    }

    /**
     * 生成唯一 ID
     * 格式：时间戳(36进制) + 6位随机字符(36进制)
     * @returns {string}
     */
    function generateId() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    // ================================================================
    //  四、工具函数
    // ================================================================

    /**
     * 格式化日期为 YYYY-MM-DD
     * @param {Date|string} date - 日期对象或可解析的日期字符串
     * @returns {string}
     */
    function formatDate(date) {
        const d = new Date(date);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    /**
     * 格式化时间为 HH:MM
     * @param {Date|string} date
     * @returns {string}
     */
    function formatTime(date) {
        const d = new Date(date);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    /**
     * 格式化日期+时间为 YYYY-MM-DD HH:MM
     * @param {Date|string} date
     * @returns {string}
     */
    function formatDateTime(date) {
        return formatDate(date) + ' ' + formatTime(date);
    }

    /**
     * 格式化文件大小为人类可读字符串
     * @param {number} bytes - 字节数
     * @returns {string} 例如 "1.5MB"
     */
    function formatFileSize(bytes) {
        if (bytes < 1024) return bytes + 'B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'KB';
        return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
    }

    /**
     * 将 Blob 转换为 Base64 DataURL 字符串
     * 用于将附件持久化到 IndexedDB（因为 IndexedDB 可以直接存 Blob，
     * 但 Base64 字符串更利于导出为 JSON 文件）
     * @param {Blob} blob
     * @returns {Promise<string>} 例如 "data:image/png;base64,iVBOR..."
     */
    function blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    /**
     * 将 Base64 DataURL 字符串还原为 Blob
     * 用于从导出的 JSON 恢复附件，或在查看器中播放视频/音频
     * @param {string} base64 - DataURL 格式字符串
     * @returns {Blob}
     */
    function base64ToBlob(base64) {
        const parts = base64.split(',');
        const mime = parts[0].match(/:(.*?);/)[1];
        const b64 = atob(parts[1]);
        const arr = new Uint8Array(b64.length);
        for (let i = 0; i < b64.length; i++) arr[i] = b64.charCodeAt(i);
        return new Blob([arr], { type: mime });
    }

    /**
     * 显示 Toast 提示消息
     * @param {string} msg - 提示文本
     * @param {number} [duration=2000] - 显示时长（毫秒）
     */
    function showToast(msg, duration = 2000) {
        const toast = document.getElementById('toast');
        toast.textContent = msg;
        toast.classList.add('show');
        setTimeout(() => toast.classList.remove('show'), duration);
    }

    /**
     * 获取给定日期所在自然周的时间范围（周一 00:00 ~ 周日 23:59:59）
     * @param {Date} date
     * @returns {{ start: Date, end: Date }}
     */
    function getWeekRange(date) {
        const d = new Date(date);
        const day = d.getDay() || 7; // getDay() 返回 0(周日)~6(周六)，转换为 1(周一)~7(周日)
        const monday = new Date(d);
        monday.setDate(d.getDate() - day + 1);
        monday.setHours(0, 0, 0, 0);
        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        sunday.setHours(23, 59, 59, 999);
        return { start: monday, end: sunday };
    }

    /**
     * 获取给定日期所在自然月的时间范围
     * @param {Date} date
     * @returns {{ start: Date, end: Date }}
     */
    function getMonthRange(date) {
        const d = new Date(date);
        const start = new Date(d.getFullYear(), d.getMonth(), 1);
        const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
        return { start, end };
    }

    /**
     * 获取给定日期所在自然年的时间范围
     * @param {Date} date
     * @returns {{ start: Date, end: Date }}
     */
    function getYearRange(date) {
        const d = new Date(date);
        const start = new Date(d.getFullYear(), 0, 1);
        const end = new Date(d.getFullYear(), 11, 31, 23, 59, 59, 999);
        return { start, end };
    }

    /**
     * HTML 转义，防止 XSS
     * @param {string} str
     * @returns {string}
     */
    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // ================================================================
    //  五、页面导航
    // ================================================================

    /**
     * 切换底部导航栏对应的页面
     * 同时更新顶部标题和页面可见性
     * @param {string} pageName - 'record' | 'history' | 'stats'
     */
    function switchPage(pageName) {
        // 隐藏所有页面，移除导航高亮
        document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
        document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));

        // 显示目标页面，高亮对应导航按钮
        document.getElementById('page-' + pageName).classList.add('active');
        document.querySelector(`.nav-btn[data-page="${pageName}"]`).classList.add('active');

        // 更新顶部标题
        const titles = { record: '我的心情', history: '历史记录', stats: '心情统计' };
        document.getElementById('header-title').textContent = titles[pageName];

        // 切换到历史或统计页时刷新数据
        if (pageName === 'history') loadHistory();
        if (pageName === 'stats') loadStats();
    }

    // ================================================================
    //  六、心情选择
    // ================================================================

    /**
     * 处理用户点击心情按钮
     * 更新全局状态 currentMood，并高亮选中按钮
     * @param {string} mood - MOOD_MAP 中的 key（如 'great', 'happy'）
     */
    function selectMood(mood) {
        currentMood = mood;

        // 移除所有心情按钮的选中状态，然后为当前按钮添加
        document.querySelectorAll('.mood-btn').forEach(b => b.classList.remove('selected'));
        document.querySelector(`.mood-btn[data-mood="${mood}"]`).classList.add('selected');

        // 更新心情文字标签
        const label = document.getElementById('mood-label');
        label.textContent = MOOD_MAP[mood].label;
        label.classList.add('active');

        // 启用保存按钮
        document.getElementById('btn-save').disabled = false;
    }

    // ================================================================
    //  七、附件处理
    // ================================================================

    /**
     * 处理用户通过文件选择器选择的文件（图片/视频/音频）
     * 根据文件的 MIME 类型判断附件类型，为图片生成预览 URL
     * @param {FileList} files - 用户选择的文件列表
     */
    async function handleFileFiles(files) {
        for (const file of files) {
            // 根据 MIME 类型判断附件类别
            const type = file.type.startsWith('image') ? 'image' :
                         file.type.startsWith('video') ? 'video' :
                         file.type.startsWith('audio') ? 'audio' : 'file';

            // 图片类型生成 blob: URL 用于即时预览，其他类型暂不预览
            const previewUrl = (type === 'image') ? URL.createObjectURL(file) : null;

            currentAttachments.push({
                id: generateId(),
                type,
                blob: file,
                previewUrl,
                fileName: file.name || `${type}_${Date.now()}`,
            });
        }
        renderAttachmentsPreview();
    }

    /**
     * 渲染记录页面的附件预览列表
     * 每个附件显示为缩略图/图标，支持点击预览和删除
     */
    function renderAttachmentsPreview() {
        const container = document.getElementById('attachments-preview');
        const list = document.getElementById('attachments-list');

        // 没有附件时隐藏预览区域
        if (currentAttachments.length === 0) {
            container.style.display = 'none';
            return;
        }

        container.style.display = 'block';
        list.innerHTML = '';

        currentAttachments.forEach((att, index) => {
            const item = document.createElement('div');
            item.className = 'attachment-item';

            // 根据附件类型显示不同的预览内容
            if (att.type === 'image' && att.previewUrl) {
                // 图片直接显示缩略图
                item.innerHTML = `<img src="${att.previewUrl}" alt="图片预览">`;
            } else if (att.type === 'video') {
                // 视频显示占位图标
                item.innerHTML = `<div class="audio-placeholder">🎬</div>`;
            } else if (att.type === 'audio') {
                // 音频显示占位图标
                item.innerHTML = `<div class="audio-placeholder">🎵</div>`;
            } else {
                item.innerHTML = `<div class="audio-placeholder">📄</div>`;
            }

            // 点击预览附件
            item.addEventListener('click', () => previewAttachment(att));

            // 删除按钮（右上角 ✕）
            const removeBtn = document.createElement('button');
            removeBtn.className = 'attachment-remove';
            removeBtn.textContent = '✕';
            removeBtn.setAttribute('aria-label', '删除附件');
            removeBtn.addEventListener('click', (e) => {
                e.stopPropagation(); // 阻止冒泡到预览点击
                if (att.previewUrl) URL.revokeObjectURL(att.previewUrl); // 释放 blob URL
                currentAttachments.splice(index, 1);
                renderAttachmentsPreview();
            });

            item.appendChild(removeBtn);
            list.appendChild(item);
        });
    }

    /**
     * 在弹窗中预览单个附件
     * 图片全屏查看，视频/音频带播放控件
     * @param {object} att - 附件对象 { type, blob, previewUrl }
     */
    function previewAttachment(att) {
        const modal = document.getElementById('view-attachment-modal');
        const content = document.getElementById('viewer-content');
        content.innerHTML = '';

        if (att.type === 'image') {
            const img = document.createElement('img');
            img.src = att.previewUrl || URL.createObjectURL(att.blob);
            img.alt = '图片预览';
            content.appendChild(img);
        } else if (att.type === 'video') {
            const video = document.createElement('video');
            video.src = URL.createObjectURL(att.blob);
            video.controls = true;
            video.autoplay = false;
            video.playsInline = true; // 移动端内联播放（不全屏）
            content.appendChild(video);
        } else if (att.type === 'audio') {
            const audio = document.createElement('audio');
            audio.src = URL.createObjectURL(att.blob);
            audio.controls = true;
            audio.autoplay = false;
            content.appendChild(audio);
        }

        modal.style.display = 'flex';
    }

    /**
     * 关闭附件预览弹窗，并释放所有 blob URL 避免内存泄漏
     * 释放逻辑：
     * 1. 释放 viewer-content 内所有 img/video/audio 的 blob: URL
     * 2. 清空 viewer-content 的 innerHTML
     * 3. 清除滑动手势监听
     */
    function closeViewer() {
        const modal = document.getElementById('view-attachment-modal');
        modal.style.display = 'none';
        const content = document.getElementById('viewer-content');
        // 释放弹窗中所有 blob: URL（无论来自记录详情还是新记录预览）
        content.querySelectorAll('img, video, audio').forEach(el => {
            if (el.src && el.src.startsWith('blob:')) URL.revokeObjectURL(el.src);
        });
        content.innerHTML = '';
        // 清除滑动手势监听
        content.removeEventListener('touchstart', viewerTouchStart);
        content.removeEventListener('touchmove', viewerTouchMove);
        content.removeEventListener('touchend', viewerTouchEnd);
    }

    /**
     * 在弹窗中预览单个附件（新记录附件，blob 在内存中）
     * 图片全屏查看，视频/音频带播放控件
     * 支持滑动手势关闭（向下拖动超过阈值时自动关闭）
     * @param {object} att - 附件对象 { type, blob, previewUrl }
     */
    function previewAttachment(att) {
        const modal = document.getElementById('view-attachment-modal');
        const content = document.getElementById('viewer-content');
        content.innerHTML = '';

        if (att.type === 'image') {
            const img = document.createElement('img');
            img.src = att.previewUrl || URL.createObjectURL(att.blob);
            img.alt = '图片预览';
            content.appendChild(img);
        } else if (att.type === 'video') {
            const video = document.createElement('video');
            video.src = URL.createObjectURL(att.blob);
            video.controls = true;
            video.autoplay = false;
            video.playsInline = true; // 移动端内联播放（不全屏）
            content.appendChild(video);
        } else if (att.type === 'audio') {
            const audio = document.createElement('audio');
            audio.src = URL.createObjectURL(att.blob);
            audio.controls = true;
            audio.autoplay = false;
            content.appendChild(audio);
        }

        modal.style.display = 'flex';
        // 绑定滑动手势关闭
        bindViewerSwipe(content, modal);
    }

    // ================================================================
    //  附件查看器滑动手势支持
    // ================================================================

    /** 滑动手势状态 */
    let viewerTouchState = { startY: 0, currentY: 0, isDragging: false };

    /** 触摸开始 */
    function viewerTouchStart(e) {
        viewerTouchState.startY = e.touches[0].clientY;
        viewerTouchState.currentY = viewerTouchState.startY;
        viewerTouchState.isDragging = true;
    }

    /** 触摸移动（图片跟随手指下滑，同时降低透明度） */
    function viewerTouchMove(e) {
        if (!viewerTouchState.isDragging) return;
        viewerTouchState.currentY = e.touches[0].clientY;
        const deltaY = viewerTouchState.currentY - viewerTouchState.startY;
        if (deltaY > 0) {
            // 只处理向下滑动
            const content = document.getElementById('viewer-content');
            content.style.transform = `translateY(${deltaY}px)`;
            content.style.opacity = Math.max(1 - deltaY / 300, 0.3);
        }
    }

    /** 触摸结束（下滑超过 150px 则关闭） */
    function viewerTouchEnd() {
        if (!viewerTouchState.isDragging) return;
        viewerTouchState.isDragging = false;
        const deltaY = viewerTouchState.currentY - viewerTouchState.startY;
        const content = document.getElementById('viewer-content');
        content.style.transform = '';
        content.style.opacity = '';
        if (deltaY > 150) {
            closeViewer();
        }
    }

    /**
     * 为附件查看器绑定滑动手势
     * @param {HTMLElement} content - viewer-content 元素
     * @param {HTMLElement} modal - 弹窗元素
     */
    function bindViewerSwipe(content, modal) {
        content.addEventListener('touchstart', viewerTouchStart, { passive: true });
        content.addEventListener('touchmove', viewerTouchMove, { passive: true });
        content.addEventListener('touchend', viewerTouchEnd);
    }

    // ================================================================
    //  八、录音功能
    // ================================================================

    /**
     * 开始录音
     * 流程：
     * 1. 通过 getUserMedia 获取麦克风权限
     * 2. 创建 MediaRecorder，优先使用 webm 格式，Safari 回退到 mp4
     * 3. 启动计时器显示录音时长
     */
    async function startRecording() {
        try {
            // 请求麦克风权限
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            recordingState.stream = stream;
            recordingState.chunks = [];
            recordingState.seconds = 0;
            recordingState.cancelled = false;

            // 选择浏览器支持的音频编码格式
            // Chrome/Edge/Firefox 支持 webm+opus；Safari 只支持 mp4/aac
            let mimeType = 'audio/webm;codecs=opus';
            if (!MediaRecorder.isTypeSupported(mimeType)) {
                mimeType = 'audio/mp4';
                if (!MediaRecorder.isTypeSupported(mimeType)) {
                    mimeType = ''; // 让浏览器自行选择默认格式
                }
            }

            recordingState.mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});

            // 当 MediaRecorder 产出数据时收集到 chunks 数组
            recordingState.mediaRecorder.ondataavailable = (e) => {
                if (e.data.size > 0) recordingState.chunks.push(e.data);
            };

            // 录音停止后的处理（可能是用户"停止"也可能是"取消"）
            recordingState.mediaRecorder.onstop = async () => {
                // 先释放麦克风
                stream.getTracks().forEach(t => t.stop());
                recordingState.stream = null;
                recordingState.active = false;
                document.getElementById('rec-wave').classList.remove('recording');

                // 如果是取消操作，丢弃数据
                if (recordingState.cancelled) {
                    recordingState.cancelled = false;
                    recordingState.chunks = [];
                    return;
                }

                // 将数据片段合并为 Blob
                const blob = new Blob(recordingState.chunks, {
                    type: recordingState.mediaRecorder.mimeType || 'audio/webm',
                });
                recordingState.chunks = [];

                // 根据编码格式决定文件扩展名
                const ext = (recordingState.mediaRecorder.mimeType || '').includes('mp4') ? 'm4a' : 'webm';

                // 添加到当前附件列表
                currentAttachments.push({
                    id: generateId(),
                    type: 'audio',
                    blob,
                    previewUrl: null,
                    fileName: `录音_${formatDateTime(new Date())}.${ext}`,
                });
                renderAttachmentsPreview();
                showToast('录音已添加');
            };

            // 开始录音（每 100ms 产出一次数据片段）
            recordingState.mediaRecorder.start(100);
            recordingState.active = true;

            // 更新 UI 状态
            document.getElementById('btn-rec-start').disabled = true;
            document.getElementById('btn-rec-stop').disabled = false;
            document.getElementById('rec-wave').classList.add('recording');

            // 启动录音计时器
            recordingState.timer = setInterval(() => {
                recordingState.seconds++;
                const mins = String(Math.floor(recordingState.seconds / 60)).padStart(2, '0');
                const secs = String(recordingState.seconds % 60).padStart(2, '0');
                document.getElementById('rec-timer').textContent = `${mins}:${secs}`;
            }, 1000);

        } catch (err) {
            showToast('无法访问麦克风，请检查权限设置');
            console.error('录音启动失败:', err);
        }
    }

    /**
     * 停止录音（保存录音）
     * 停止后 MediaRecorder 会触发 onstop 事件，在其中完成数据合并和保存
     * 注意：onstop 是异步的，调用后 active 仍为 true，直到 onstop 回调中才设为 false
     */
    function stopRecording() {
        if (recordingState.mediaRecorder && recordingState.mediaRecorder.state !== 'inactive') {
            recordingState.mediaRecorder.stop();
        }
        // 清除计时器
        if (recordingState.timer) {
            clearInterval(recordingState.timer);
            recordingState.timer = null;
        }
        // 恢复按钮状态
        document.getElementById('btn-rec-start').disabled = false;
        document.getElementById('btn-rec-stop').disabled = true;
    }

    /**
     * 取消录音（不保存）
     * 关闭弹窗并丢弃已录制的音频数据
     */
    function cancelRecording() {
        document.getElementById('record-audio-modal').style.display = 'none';
        // 如果正在录音，标记取消并停止（onstop 中会检查 cancelled 并丢弃数据）
        if (recordingState.active) {
            recordingState.cancelled = true;
            stopRecording();
        }
        // 重置 UI
        document.getElementById('rec-timer').textContent = '00:00';
        document.getElementById('btn-rec-start').disabled = false;
        document.getElementById('btn-rec-stop').disabled = true;
    }

    /**
     * 关闭录音弹窗（点击遮罩层时触发）
     * 如果正在录音，等同取消操作
     */
    function closeRecordModal() {
        // 直接走取消逻辑（包含弹窗关闭 + 录音停止 + UI 重置）
        cancelRecording();
    }

    /**
     * 打开录音弹窗，重置状态
     */
    function openRecordModal() {
        document.getElementById('record-audio-modal').style.display = 'flex';
        document.getElementById('rec-timer').textContent = '00:00';
        document.getElementById('btn-rec-start').disabled = false;
        document.getElementById('btn-rec-stop').disabled = true;
        recordingState.cancelled = false;
    }

    // ================================================================
    //  九、保存记录
    // ================================================================

    /**
     * 保存一条心情记录到 IndexedDB
     * 流程：
     * 1. 校验是否选择了心情
     * 2. 将所有附件转为 Base64 后存入 files 仓
     * 3. 创建记录对象（包含附件 ID 列表）存入 records 仓
     * 4. 重置表单
     */
    async function saveRecord() {
        if (!currentMood) {
            showToast('请先选择心情');
            return;
        }

        const now = new Date();
        const note = document.getElementById('mood-note').value.trim();

        // 创建记录对象
        const record = {
            id: generateId(),
            date: now.toISOString(), // ISO 8601 格式，便于排序和比较
            mood: currentMood,
            note,
            attachmentIds: [],
        };

        // 逐个保存附件到 files 仓
        for (const att of currentAttachments) {
            try {
                const base64 = await blobToBase64(att.blob);
                const fileRecord = {
                    id: att.id,
                    type: att.type,
                    data: base64,         // Base64 DataURL，便于 JSON 导出
                    fileName: att.fileName,
                    size: att.blob.size,  // 原始文件大小（字节），用于显示
                    recordId: record.id,  // 关联到所属记录，便于级联删除
                };
                await dbPut(STORE_FILES, fileRecord);
                record.attachmentIds.push(att.id);
            } catch (err) {
                console.error('附件保存失败:', err);
                showToast('部分附件保存失败');
            }
        }

        // 保存记录
        try {
            await dbPut(STORE_RECORDS, record);
            showToast('记录成功！');
            resetRecordForm();
        } catch (err) {
            console.error('记录保存失败:', err);
            showToast('保存失败，请重试');
        }
    }

    /**
     * 重置记录表单到初始状态
     * 释放所有 blob URL，清空附件列表和输入
     */
    function resetRecordForm() {
        currentMood = null;
        // 释放所有附件的预览 blob URL
        currentAttachments.forEach(a => {
            if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        });
        currentAttachments = [];

        document.querySelectorAll('.mood-btn').forEach(b => b.classList.remove('selected'));
        document.getElementById('mood-label').textContent = '请选择心情';
        document.getElementById('mood-label').classList.remove('active');
        document.getElementById('mood-note').value = '';
        document.getElementById('btn-save').disabled = true;
        renderAttachmentsPreview();
    }

    // ================================================================
    //  十、历史记录
    // ================================================================

    /**
     * 加载并渲染历史记录列表
     * 根据月份筛选器和心情类型筛选器过滤记录，按日期降序排列
     */
    async function loadHistory() {
        const monthInput = document.getElementById('filter-month');
        const moodFilter = document.getElementById('filter-mood').value;

        // 首次进入时设置月份筛选器为当前月份
        if (!monthInput.value) {
            const now = new Date();
            monthInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        }

        // 解析筛选的年月，计算时间范围
        const [year, month] = monthInput.value.split('-').map(Number);
        const startDate = new Date(year, month - 1, 1);
        const endDate = new Date(year, month, 0, 23, 59, 59, 999);

        // 获取所有记录并过滤
        const allRecords = await dbGetAll(STORE_RECORDS);
        let records = allRecords.filter(r => {
            const d = new Date(r.date);
            return d >= startDate && d <= endDate;
        });

        // 按心情类型二次过滤
        if (moodFilter !== 'all') {
            records = records.filter(r => r.mood === moodFilter);
        }

        // 按日期降序排列（最新的在前）
        records.sort((a, b) => new Date(b.date) - new Date(a.date));

        renderHistory(records);
    }

    /**
     * 渲染历史记录列表到 DOM
     * 按日期分组，每天显示一个日期头，然后是该天的所有记录
     * @param {object[]} records - 过滤并排序后的记录数组
     */
    function renderHistory(records) {
        const list = document.getElementById('history-list');

        if (records.length === 0) {
            list.innerHTML = `<div class="empty-state">
                <span class="empty-icon">📝</span>
                <p>暂无记录</p>
            </div>`;
            return;
        }

        const weekDays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
        let html = '';
        let lastDate = '';

        records.forEach(record => {
            const dateStr = formatDate(record.date);

            // 如果日期和上一条不同，插入日期分隔头
            if (dateStr !== lastDate) {
                const d = new Date(record.date);
                html += `<div class="history-date-header">${dateStr} ${weekDays[d.getDay()]}</div>`;
                lastDate = dateStr;
            }

            const mood = MOOD_MAP[record.mood] || MOOD_MAP.meh;
            const noteText = record.note || '（无备注）';
            const attachCount = (record.attachmentIds || []).length;

            html += `<div class="history-item" data-id="${record.id}">
                <span class="history-mood">${mood.emoji}</span>
                <div class="history-info">
                    <div class="history-note">${escapeHtml(noteText)}</div>
                    <div class="history-meta">
                        <span>${formatTime(record.date)}</span>
                        <span>${mood.label}</span>
                        ${attachCount > 0 ? `<span class="history-attach-count">📎 ${attachCount}</span>` : ''}
                    </div>
                </div>
            </div>`;
        });

        list.innerHTML = html;

        // 为每条记录绑定点击事件 → 打开详情弹窗
        list.querySelectorAll('.history-item').forEach(item => {
            item.addEventListener('click', () => showRecordDetail(item.dataset.id));
        });
    }

    /**
     * 显示某条记录的详情弹窗
     * 包括心情、日期、备注、附件缩略图
     * 支持在弹窗中查看附件和删除记录
     * @param {string} recordId - 记录 ID
     */
    async function showRecordDetail(recordId) {
        const record = await dbGet(STORE_RECORDS, recordId);
        if (!record) return;

        const mood = MOOD_MAP[record.mood] || MOOD_MAP.meh;

        // 填充基本信息
        document.getElementById('detail-mood').textContent = mood.emoji;
        document.getElementById('detail-date').textContent = formatDateTime(record.date) + ' · ' + mood.label;
        document.getElementById('detail-note').textContent = record.note || '（无备注）';

        // 加载并渲染附件
        const attachContainer = document.getElementById('detail-attachments');
        attachContainer.innerHTML = '';

        if (record.attachmentIds && record.attachmentIds.length > 0) {
            for (const attId of record.attachmentIds) {
                const fileRec = await dbGet(STORE_FILES, attId);
                if (!fileRec) continue;

                const item = document.createElement('div');
                item.className = 'attachment-item';

                // 根据类型显示缩略图或图标
                if (fileRec.type === 'image') {
                    // 图片直接用 Base64 作为 src
                    item.innerHTML = `<img src="${fileRec.data}" alt="图片">`;
                } else {
                    const icon = fileRec.type === 'video' ? '🎬' : '🎵';
                    item.innerHTML = `<div class="audio-placeholder">${icon}</div>`;
                }

                // 添加文件名标签（帮助用户区分多个附件）
                if (fileRec.fileName) {
                    const nameLabel = document.createElement('div');
                    nameLabel.className = 'attachment-name-label';
                    nameLabel.textContent = fileRec.fileName.length > 12
                        ? fileRec.fileName.slice(0, 12) + '...'
                        : fileRec.fileName;
                    nameLabel.title = fileRec.fileName;
                    item.appendChild(nameLabel);
                }

                // 点击在查看器中打开（使用统一的 blob URL 管理，确保关闭时释放）
                item.addEventListener('click', () => {
                    const modal = document.getElementById('view-attachment-modal');
                    const content = document.getElementById('viewer-content');
                    content.innerHTML = '';

                    if (fileRec.type === 'image') {
                        // 图片直接显示 Base64 DataURL（不需要 blob URL，无泄漏风险）
                        content.innerHTML = `<img src="${fileRec.data}" alt="图片">`;
                    } else if (fileRec.type === 'video') {
                        // 视频需要转为 Blob 才能播放（<video> 标签支持 blob: URL）
                        const blob = base64ToBlob(fileRec.data);
                        const url = URL.createObjectURL(blob);
                        const video = document.createElement('video');
                        video.src = url;
                        video.controls = true;
                        video.autoplay = true;
                        video.playsInline = true;
                        content.appendChild(video);
                    } else if (fileRec.type === 'audio') {
                        const blob = base64ToBlob(fileRec.data);
                        const url = URL.createObjectURL(blob);
                        const audio = document.createElement('audio');
                        audio.src = url;
                        audio.controls = true;
                        audio.autoplay = true;
                        content.appendChild(audio);
                    }

                    modal.style.display = 'flex';
                    // 绑定滑动手势关闭
                    bindViewerSwipe(content, modal);
                });

                attachContainer.appendChild(item);
            }
        }

        // 绑定删除按钮
        document.getElementById('btn-delete-record').onclick = async () => {
            if (confirm('确定要删除这条记录吗？删除后不可恢复。')) {
                await deleteRecord(recordId);
                closeDetailModal();
                loadHistory();
                showToast('已删除');
            }
        };

        document.getElementById('detail-modal').style.display = 'flex';
    }

    /**
     * 删除一条记录及其所有关联附件
     * @param {string} recordId - 记录 ID
     */
    async function deleteRecord(recordId) {
        // 删除记录本身
        await dbDelete(STORE_RECORDS, recordId);
        // 查找并删除所有关联附件
        const allFiles = await dbGetAll(STORE_FILES);
        for (const f of allFiles) {
            if (f.recordId === recordId) {
                await dbDelete(STORE_FILES, f.id);
            }
        }
    }

    /**
     * 关闭记录详情弹窗
     */
    function closeDetailModal() {
        document.getElementById('detail-modal').style.display = 'none';
        closeViewer(); // 同时关闭可能打开的附件查看器
    }

    // ================================================================
    //  十一、统计功能
    // ================================================================

    /**
     * 加载统计数据
     * 根据当前统计维度（周/月/年）筛选记录，然后分别渲染概览、图表和分布
     */
    async function loadStats() {
        const allRecords = await dbGetAll(STORE_RECORDS);
        const now = new Date();

        // 根据维度计算时间范围
        let range, periodLabel;
        if (currentStatPeriod === 'week') {
            range = getWeekRange(now);
            periodLabel = '本周';
        } else if (currentStatPeriod === 'month') {
            range = getMonthRange(now);
            periodLabel = '本月';
        } else {
            range = getYearRange(now);
            periodLabel = '本年';
        }

        // 过滤出时间范围内的记录（用于统计图表和概览数据）
        const filtered = allRecords.filter(r => {
            const d = new Date(r.date);
            return d >= range.start && d <= range.end;
        });

        renderStatsOverview(filtered, periodLabel, allRecords);
        renderStatsChart(filtered, range, currentStatPeriod);
        renderStatsDetails(filtered);
    }

    /**
     * 渲染统计概览卡片
     * 包含：记录总数、连续打卡天数、最常见心情
     * @param {object[]} records - 筛选后的记录（用于计算总数和最常心情）
     * @param {string} periodLabel - 时间范围标签（"本周"/"本月"/"本年"）
     * @param {object[]} allRecords - 全部记录（用于准确计算连续打卡天数）
     */
    function renderStatsOverview(records, periodLabel, allRecords) {
        const container = document.getElementById('stats-overview');
        const totalCount = records.length;

        // 统计每种心情出现次数
        const moodCounts = {};
        records.forEach(r => {
            moodCounts[r.mood] = (moodCounts[r.mood] || 0) + 1;
        });

        // 找出出现次数最多的心情
        let topMood = null;
        let topCount = 0;
        Object.entries(moodCounts).forEach(([mood, count]) => {
            if (count > topCount) {
                topMood = mood;
                topCount = count;
            }
        });

        // 计算连续打卡天数（从今天往前数，使用全部记录）
        let streak = 0;
        if (allRecords && allRecords.length > 0) {
            const dateSet = new Set(allRecords.map(r => formatDate(r.date)));
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            let checkDate = new Date(today);
            while (dateSet.has(formatDate(checkDate))) {
                streak++;
                checkDate.setDate(checkDate.getDate() - 1);
            }
        }

        const topMoodEmoji = topMood ? MOOD_MAP[topMood].emoji : '-';
        const topMoodLabel = topMood ? MOOD_MAP[topMood].label : '-';

        container.innerHTML = `
            <div class="stat-card">
                <div class="stat-value">${totalCount}</div>
                <div class="stat-label">${periodLabel}记录</div>
            </div>
            <div class="stat-card">
                <div class="stat-value">${streak}</div>
                <div class="stat-label">连续打卡(天)</div>
            </div>
            <div class="stat-card">
                <div class="stat-value">${topMoodEmoji}</div>
                <div class="stat-label">最常${topMoodLabel}</div>
            </div>
        `;
    }

    /**
     * 使用 Chart.js 渲染统计趋势图表
     * - 周：折线图，X 轴为周一~周日
     * - 月：折线图，X 轴为 1~31 日
     * - 年：柱状图，X 轴为 1~12 月
     * @param {object[]} records - 筛选后的记录
     * @param {{ start: Date, end: Date }} range - 时间范围
     * @param {string} period - 'week' | 'month' | 'year'
     */
    function renderStatsChart(records, range, period) {
        const ctx = document.getElementById('stats-chart').getContext('2d');

        // 销毁旧图表实例（避免叠加）
        if (chartInstance) {
            chartInstance.destroy();
            chartInstance = null;
        }

        // 根据维度生成 X 轴标签和数据映射
        let labels = [];
        let dataMap = {};

        if (period === 'week') {
            const weekDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
            const start = new Date(range.start);
            for (let i = 0; i < 7; i++) {
                const d = new Date(start);
                d.setDate(start.getDate() + i);
                const key = formatDate(d);
                labels.push(weekDays[i]);
                dataMap[key] = 0;
            }
            records.forEach(r => {
                const key = formatDate(r.date);
                if (key in dataMap) dataMap[key]++;
            });
        } else if (period === 'month') {
            const daysInMonth = new Date(range.end.getFullYear(), range.end.getMonth() + 1, 0).getDate();
            for (let i = 1; i <= daysInMonth; i++) {
                const key = `${range.start.getFullYear()}-${String(range.start.getMonth() + 1).padStart(2, '0')}-${String(i).padStart(2, '0')}`;
                labels.push(String(i));
                dataMap[key] = 0;
            }
            records.forEach(r => {
                const key = formatDate(r.date);
                if (key in dataMap) dataMap[key]++;
            });
        } else {
            // 年：按月汇总
            const months = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
            labels = months;
            for (let i = 0; i < 12; i++) {
                dataMap[i] = 0;
            }
            records.forEach(r => {
                const month = new Date(r.date).getMonth();
                dataMap[month]++;
            });
        }

        const data = Object.values(dataMap);

        // 创建图表
        chartInstance = new Chart(ctx, {
            type: period === 'year' ? 'bar' : 'line', // 年用柱状图，月/周用折线图
            data: {
                labels,
                datasets: [{
                    label: '记录次数',
                    data,
                    borderColor: '#667eea',
                    backgroundColor: period === 'year'
                        ? 'rgba(102, 126, 234, 0.5)'
                        : 'rgba(102, 126, 234, 0.1)',
                    borderWidth: period === 'year' ? 0 : 2,
                    fill: period !== 'year',
                    tension: 0.4, // 折线平滑度
                    pointBackgroundColor: '#667eea',
                    pointBorderColor: '#fff',
                    pointBorderWidth: 2,
                    pointRadius: period === 'year' ? 0 : 4,
                    pointHoverRadius: 6,
                    borderRadius: period === 'year' ? 8 : 0,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        backgroundColor: '#2d3748',
                        titleFont: { size: 13 },
                        bodyFont: { size: 12 },
                        cornerRadius: 8,
                        padding: 10,
                    },
                },
                scales: {
                    y: {
                        beginAtZero: true,
                        ticks: { stepSize: 1, font: { size: 11 }, color: '#a0aec0' },
                        grid: { color: 'rgba(0,0,0,0.05)' },
                    },
                    x: {
                        ticks: {
                            font: { size: 11 },
                            color: '#a0aec0',
                            maxRotation: 0,
                            autoSkip: true,
                            maxTicksLimit: period === 'month' ? 15 : 12,
                        },
                        grid: { display: false },
                    },
                },
            },
        });
    }

    /**
     * 渲染心情分布详情（每种心情的出现次数和占比）
     * @param {object[]} records - 筛选后的记录
     */
    function renderStatsDetails(records) {
        const container = document.getElementById('stats-details');
        const totalCount = records.length;

        if (totalCount === 0) {
            container.innerHTML = '<p style="text-align:center;color:var(--text-lighter);padding:20px;">暂无数据</p>';
            return;
        }

        // 统计每种心情的次数
        const moodCounts = {};
        Object.keys(MOOD_MAP).forEach(m => moodCounts[m] = 0);
        records.forEach(r => {
            if (moodCounts[r.mood] !== undefined) moodCounts[r.mood]++;
        });

        // 渲染每种心情的进度条
        let html = '<h3>心情分布</h3>';
        Object.entries(MOOD_MAP).forEach(([key, info]) => {
            const count = moodCounts[key] || 0;
            const pct = totalCount > 0 ? (count / totalCount * 100) : 0;
            html += `<div class="stats-mood-row">
                <span class="stats-mood-emoji">${info.emoji}</span>
                <span class="stats-mood-name">${info.label}</span>
                <div class="stats-mood-bar-bg">
                    <div class="stats-mood-bar" style="width:${pct}%;background:${info.color};"></div>
                </div>
                <span class="stats-mood-count">${count}</span>
            </div>`;
        });

        container.innerHTML = html;
    }

    // ================================================================
    //  十二、数据导出 / 导入
    // ================================================================

    /**
     * 导出所有数据为 JSON 文件
     * 包含两部分：
     * 1. readable：人类可读的记录列表（不含附件，适合查看）
     * 2. full：完整数据（含附件 Base64，可用于导入恢复）
     *
     * 注意：如果附件较多/较大，导出的 JSON 文件体积会很大
     */
    async function exportData() {
        try {
            const records = await dbGetAll(STORE_RECORDS);
            const files = await dbGetAll(STORE_FILES);

            if (records.length === 0) {
                showToast('暂无数据可导出');
                return;
            }

            // 构建完整导出对象（含附件 Base64 数据，用于备份恢复）
            const exportObj = {
                _meta: {
                    appName: '心情记录',
                    version: 1,
                    exportDate: new Date().toISOString(),
                    recordCount: records.length,
                    fileCount: files.length,
                },
                records,
                files,
            };

            // 构建人类可读的记录摘要（不含附件，适合快速浏览）
            const readable = records.map(r => ({
                日期: formatDateTime(r.date),
                心情: MOOD_MAP[r.mood]?.label || r.mood,
                表情: MOOD_MAP[r.mood]?.emoji || '',
                备注: r.note || '',
                附件数: (r.attachmentIds || []).length,
            }));

            const jsonStr = JSON.stringify({ readable, full: exportObj }, null, 2);
            const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
            const url = URL.createObjectURL(blob);

            // 创建临时 <a> 标签触发下载
            const a = document.createElement('a');
            a.href = url;
            a.download = `心情记录_${formatDate(new Date())}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);

            showToast(`已导出 ${records.length} 条记录`);
        } catch (err) {
            console.error('导出失败:', err);
            showToast('导出失败');
        }
    }

    /**
     * 从 JSON 文件导入数据
     * 会覆盖已有的同名 ID 记录（upsert 语义），不同 ID 的记录会追加
     * @param {File} file - 用户选择的 JSON 文件
     */
    async function importData(file) {
        try {
            const text = await file.text();
            const data = JSON.parse(text);

            // 检查文件格式
            if (!data.full || !data.full.records) {
                showToast('无效的导入文件格式');
                return;
            }

            const { records, files } = data.full;

            // 显示导入预览，让用户确认
            const recordCount = Array.isArray(records) ? records.length : 0;
            const fileCount = Array.isArray(files) ? files.length : 0;
            const exportDate = data.full._meta?.exportDate
                ? formatDateTime(data.full._meta.exportDate)
                : '未知';

            const confirmed = confirm(
                `确认导入以下数据？\n\n` +
                `📄 导出时间：${exportDate}\n` +
                `📝 记录数量：${recordCount} 条\n` +
                `📎 附件数量：${fileCount} 个\n\n` +
                `说明：相同 ID 的记录会被覆盖，新记录会追加到现有数据中。`
            );
            if (!confirmed) return;

            let importedRecords = 0;
            let importedFiles = 0;

            // 导入附件（先导附件，因为记录引用附件 ID）
            if (Array.isArray(files)) {
                for (const f of files) {
                    if (f.id && f.data) {
                        await dbPut(STORE_FILES, f);
                        importedFiles++;
                    }
                }
            }

            // 导入记录
            if (Array.isArray(records)) {
                for (const r of records) {
                    if (r.id && r.date) {
                        await dbPut(STORE_RECORDS, r);
                        importedRecords++;
                    }
                }
            }

            showToast(`导入成功：${importedRecords} 条记录，${importedFiles} 个附件`);
        } catch (err) {
            console.error('导入失败:', err);
            showToast('导入失败，请检查文件格式');
        }
    }

    // ================================================================
    //  十三、事件绑定
    // ================================================================

    /**
     * 绑定所有 UI 交互事件
     * 在 DOMContentLoaded 后调用一次
     */
    function bindEvents() {
        // —— 底部导航栏 ——
        document.querySelectorAll('.nav-btn').forEach(btn => {
            btn.addEventListener('click', () => switchPage(btn.dataset.page));
        });

        // —— 心情选择按钮 ——
        document.querySelectorAll('.mood-btn').forEach(btn => {
            btn.addEventListener('click', () => selectMood(btn.dataset.mood));
        });

        // —— 保存按钮 ——
        document.getElementById('btn-save').addEventListener('click', saveRecord);

        // —— 附件操作按钮（6种：拍照/图片/录像/视频/录音/音频） ——
        document.querySelectorAll('.attach-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.action;
                switch (action) {
                    case 'photo':
                        // 拍照：使用 capture 属性直接调起系统相机
                        document.getElementById('file-camera-image').click();
                        break;
                    case 'image':
                        // 从相册选择图片
                        document.getElementById('file-image').click();
                        break;
                    case 'video-record':
                        // 录像：使用 capture 属性直接调起系统摄像机
                        document.getElementById('file-camera-video').click();
                        break;
                    case 'video':
                        // 从相册选择视频
                        document.getElementById('file-video').click();
                        break;
                    case 'audio-record':
                        // 打开录音弹窗（使用 MediaRecorder API）
                        openRecordModal();
                        break;
                    case 'audio':
                        // 从文件选择音频
                        document.getElementById('file-audio').click();
                        break;
                }
            });
        });

        // —— 文件选择器 change 事件（共 5 个隐藏的 <input type="file">） ——
        const fileInputs = [
            { id: 'file-image',        handler: (f) => handleFileFiles(f) },
            { id: 'file-video',        handler: (f) => handleFileFiles(f) },
            { id: 'file-audio',        handler: (f) => handleFileFiles(f) },
            { id: 'file-camera-image', handler: (f) => handleFileFiles(f) },
            { id: 'file-camera-video', handler: (f) => handleFileFiles(f) },
        ];
        fileInputs.forEach(({ id, handler }) => {
            document.getElementById(id).addEventListener('change', (e) => {
                if (e.target.files.length) handler(e.target.files);
                e.target.value = ''; // 重置，允许重复选择同一文件
            });
        });

        // —— 录音弹窗 ——
        document.getElementById('btn-rec-start').addEventListener('click', startRecording);
        document.getElementById('btn-rec-stop').addEventListener('click', stopRecording);
        document.getElementById('btn-rec-cancel').addEventListener('click', cancelRecording);
        document.querySelector('#record-audio-modal .modal-overlay').addEventListener('click', closeRecordModal);

        // —— 附件查看器弹窗 ——
        document.getElementById('viewer-close').addEventListener('click', closeViewer);
        document.querySelector('#view-attachment-modal .modal-overlay').addEventListener('click', closeViewer);

        // —— 记录详情弹窗 ——
        document.getElementById('detail-close').addEventListener('click', closeDetailModal);
        document.querySelector('#detail-modal .modal-overlay').addEventListener('click', closeDetailModal);

        // —— 历史记录筛选器 ——
        document.getElementById('filter-month').addEventListener('change', loadHistory);
        document.getElementById('filter-mood').addEventListener('change', loadHistory);

        // —— 统计维度切换标签 ——
        document.querySelectorAll('.stats-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.stats-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                currentStatPeriod = tab.dataset.period;
                loadStats();
            });
        });

        // —— 导出按钮（顶部右侧 📥） ——
        document.getElementById('btn-export').addEventListener('click', exportData);

        // —— 导入按钮（顶部右侧 📤） ——
        document.getElementById('btn-import').addEventListener('click', () => {
            document.getElementById('file-import').click();
        });
        document.getElementById('file-import').addEventListener('change', async (e) => {
            if (e.target.files.length > 0) {
                await importData(e.target.files[0]);
                e.target.value = '';
            }
        });
    }

    // ================================================================
    //  十四、网络状态与离线更新检测
    // ================================================================

    /**
     * 初始化网络状态监听
     * - 监听 online/offline 事件，更新 UI 状态提示
     * - 监听 Service Worker 的更新消息
     * - 页面可见时（从后台切回），检查是否有新版本
     */
    function initNetworkStatus() {
        const statusEl = document.getElementById('network-status');
        if (!statusEl) return;

        /**
         * 更新网络状态 UI
         * @param {boolean} online - 是否在线
         */
        function updateStatus(online) {
            if (online) {
                statusEl.className = 'network-status online';
                statusEl.textContent = '✅ 已连接';
                statusEl.onclick = null;
                // 在线时检查更新
                checkForUpdates();
            } else {
                statusEl.className = 'network-status offline';
                statusEl.textContent = '📴 离线模式 · 数据已保存';
                statusEl.onclick = null;
            }
        }

        // 监听浏览器在线/离线事件
        window.addEventListener('online', () => {
            updateStatus(true);
            showToast('网络已恢复');
        });
        window.addEventListener('offline', () => {
            updateStatus(false);
            showToast('已切换到离线模式');
        });

        // 初始检测（首次加载时）
        updateStatus(navigator.onLine);

        // 监听 Service Worker 发来的更新消息
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.addEventListener('message', (event) => {
                const data = event.data;
                if (data && data.type === 'UPDATE_STATUS') {
                    if (data.hasUpdate) {
                        // 有新版本可用
                        statusEl.className = 'network-status update';
                        statusEl.textContent = '🔄 发现新版本，点击更新';
                        statusEl.onclick = () => {
                            // 通知 Service Worker 跳过等待，立即激活
                            navigator.serviceWorker.getRegistration().then((reg) => {
                                if (reg && reg.waiting) {
                                    reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                                }
                                // 直接刷新页面加载新版本
                                window.location.reload();
                            });
                        };
                    } else if (data.offline) {
                        updateStatus(false);
                    }
                }
            });

            // 从后台切回前台时，检查是否有更新
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && navigator.onLine) {
                    checkForUpdates();
                }
            });
        }
    }

    /**
     * 通知 Service Worker 检查服务器上是否有新版本
     * Service Worker 会在后台静默对比缓存版本和网络版本
     */
    function checkForUpdates() {
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'CHECK_UPDATE' });
        }
    }

    // ================================================================
    //  十五、应用初始化
    // ================================================================

    /**
     * 应用入口函数
     * 打开数据库 → 绑定事件 → 注册 Service Worker → 初始化网络状态
     */
    async function init() {
        // 防止重复初始化（DOMContentLoaded 和 readyState 检查可能触发两次）
        if (initialized) return;
        initialized = true;

        try {
            await openDB();
            bindEvents();

            // 注册 Service Worker（实现 PWA 离线缓存）
            if ('serviceWorker' in navigator) {
                try {
                    const registration = await navigator.serviceWorker.register('./sw.js');
                    console.log('Service Worker 注册成功');

                    // 如果已经有新的 SW 在等待激活，提示用户更新
                    registration.addEventListener('updatefound', () => {
                        const newWorker = registration.installing;
                        newWorker.addEventListener('statechange', () => {
                            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                // 新版本已安装，但旧的还在控制页面
                                const statusEl = document.getElementById('network-status');
                                if (statusEl) {
                                    statusEl.className = 'network-status update';
                                    statusEl.textContent = '🔄 发现新版本，点击更新';
                                    statusEl.onclick = () => {
                                        newWorker.postMessage({ type: 'SKIP_WAITING' });
                                        window.location.reload();
                                    };
                                }
                            }
                        });
                    });
                } catch (err) {
                    console.warn('Service Worker 注册失败（不影响核心功能）:', err);
                }
            }

            // 初始化网络状态检测和更新提示
            initNetworkStatus();

            console.log('心情记录 App 初始化完成');
        } catch (err) {
            console.error('应用初始化失败:', err);
            showToast('应用初始化失败，请刷新页面重试');
        }
    }

    // 确保 DOM 加载完成后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        // DOM 已经加载完成（例如脚本放在 body 底部）
        init();
    }

})();
