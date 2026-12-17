const DEBUG_MODE = false; // Set to true for development logging
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB in bytes, per JSON file
const ERROR_DISMISS_TIME = 5000; // 5 seconds
const ERROR_FADE_TIME = 300; // 300ms

const FILE_TYPE = {
    FOLLOWERS: 'followers',
    FOLLOWING: 'following'
};

const debug = {
    log: (...args) => DEBUG_MODE && console.log(...args),
    warn: (...args) => DEBUG_MODE && console.warn(...args),
    error: (...args) => console.error(...args) // Always show errors
};

let followersData = null;
let followingData = null;
let notFollowingBackList = [];
let notFollowedBackList = [];

const exportFile = document.getElementById('exportFile');
const exportFileName = document.getElementById('exportFileName');
const exportUpload = document.getElementById('exportUpload');
const analyzeBtn = document.getElementById('analyzeBtn');
const resultsSection = document.getElementById('results');
const sortSelect = document.getElementById('sortSelect');
const uploadTitle = document.getElementById('uploadTitle');
const steps = document.getElementById('steps');

exportFile.addEventListener('change', handleUpload);
analyzeBtn.addEventListener('click', analyzeData);
sortSelect.addEventListener('change', renderResults);
['dragenter', 'dragover'].forEach(type => exportFile.addEventListener(type, () => exportUpload.classList.add('dragover')));
['dragleave', 'drop'].forEach(type => exportFile.addEventListener(type, () => exportUpload.classList.remove('dragover')));

function classifyFile(path) {
    const name = path.split('/').pop();
    if (/^followers(_\d+)?\.json$/.test(name)) return FILE_TYPE.FOLLOWERS;
    if (name === 'following.json') return FILE_TYPE.FOLLOWING;
    return null;
}

function setAnalyzed(on) {
    document.body.classList.toggle('analyzed', on);
    uploadTitle.textContent = on ? 'Choose another file' : 'Drop your export here';
    steps.open = !on;
}

function resetUpload(message) {
    resultsSection.classList.add('hidden');
    setAnalyzed(false);
    followersData = null;
    followingData = null;
    analyzeBtn.disabled = true;
    exportFile.value = '';
    exportFileName.textContent = '';
    exportUpload.classList.remove('has-file');
    if (message) showError(message);
}

async function handleUpload(event) {
    const files = [...event.target.files];
    if (files.length === 0) return;

    try {
        const entries = []; // { name, type, text }

        for (const file of files) {
            if (/\.zip$/i.test(file.name)) {
                entries.push(...await readZipEntries(file));
            } else if (/\.json$/i.test(file.name)) {
                const type = classifyFile(file.name);
                if (!type) continue;
                if (file.size > MAX_FILE_SIZE) throw new Error(`${file.name} is too large (max ${MAX_FILE_SIZE / 1024 / 1024}MB).`);
                entries.push({ name: file.name, type, text: await file.text() });
            } else {
                throw new Error(`Unsupported file: ${file.name}. Upload the ZIP from Instagram.`);
            }
        }

        const followers = new Map();
        const following = new Map();
        const used = [];

        for (const entry of entries) {
            debug.log(`Parsing ${entry.type} from ${entry.name}`);
            const target = entry.type === FILE_TYPE.FOLLOWERS ? followers : following;
            parseInstagramData(JSON.parse(entry.text), entry.type).forEach((ts, user) => {
                if (!target.has(user)) target.set(user, ts);
            });
            used.push(entry.name.split('/').pop());
        }

        if (followers.size === 0 || following.size === 0) {
            const missing = followers.size === 0 ? 'followers' : 'following';
            resetUpload(`Couldn't find ${missing} data in your upload. Make sure the export includes Connections → Followers and following, in JSON format.`);
            return;
        }

        followersData = followers;
        followingData = following;
        exportFileName.textContent = `Found ${followers.size} followers and ${following.size} following (${used.join(', ')})`;
        exportUpload.classList.add('has-file');
        analyzeBtn.disabled = false;
        resultsSection.classList.add('hidden');
    } catch (error) {
        if (error instanceof SyntaxError) {
            resetUpload('Invalid JSON in your export. Make sure you chose JSON as the format.');
        } else {
            resetUpload(`Error processing upload: ${error.message}`);
        }
    }
}

/**
 * Read followers/following JSON entries out of a ZIP without any library.
 * Reads only the central directory plus the matching entries, so large
 * exports are not loaded into memory. ZIP64 archives are not supported.
 */
async function readZipEntries(file) {
    const tailSize = Math.min(file.size, 65557);
    const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer());

    let eocd = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
        if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error(`${file.name} is not a valid ZIP file.`);

    const cdSize = tail.getUint32(eocd + 12, true);
    const cdOffset = tail.getUint32(eocd + 16, true);
    if (cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
        throw new Error('This ZIP is too large to read here. Re-export with only Followers and following selected.');
    }

    const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
    const decoder = new TextDecoder();
    const found = [];

    for (let pos = 0; pos + 46 <= cd.byteLength && cd.getUint32(pos, true) === 0x02014b50;) {
        const method = cd.getUint16(pos + 10, true);
        const compSize = cd.getUint32(pos + 20, true);
        const size = cd.getUint32(pos + 24, true);
        const nameLen = cd.getUint16(pos + 28, true);
        const extraLen = cd.getUint16(pos + 30, true);
        const commentLen = cd.getUint16(pos + 32, true);
        const localOffset = cd.getUint32(pos + 42, true);
        const name = decoder.decode(new Uint8Array(cd.buffer, pos + 46, nameLen));
        pos += 46 + nameLen + extraLen + commentLen;

        const type = classifyFile(name);
        if (!type) continue;
        if (size > MAX_FILE_SIZE) throw new Error(`${name} is too large (max ${MAX_FILE_SIZE / 1024 / 1024}MB).`);
        found.push({ name, type, method, compSize, localOffset });
    }

    const entries = [];
    for (const f of found) {
        const local = new DataView(await file.slice(f.localOffset, f.localOffset + 30).arrayBuffer());
        const start = f.localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
        const raw = file.slice(start, start + f.compSize);

        let text;
        if (f.method === 0) {
            text = await raw.text();
        } else if (f.method === 8) {
            text = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
        } else {
            throw new Error(`Unsupported compression in ${f.name}.`);
        }
        entries.push({ name: f.name, type: f.type, text });
    }
    return entries;
}

function showError(message) {
    const errorDiv = document.createElement('div');
    errorDiv.className = 'error-message';
    errorDiv.textContent = message;

    const header = document.querySelector('header');
    const existingError = document.querySelector('.error-message');
    if (existingError) {
        existingError.remove();
    }

    header.after(errorDiv);

    setTimeout(() => {
        errorDiv.classList.add('fade-out');
        setTimeout(() => errorDiv.remove(), ERROR_FADE_TIME);
    }, ERROR_DISMISS_TIME);
}

/**
 * Parse Instagram JSON data export files and extract usernames
 *
 * Instagram export files come in two different formats:
 *
 * 1. following.json format:
 *    { relationships_following: [
 *        { title: "username", ... },
 *        { title: "another_user", ... }
 *    ]}
 *
 * 2. followers_1.json format:
 *    { relationships_followers: [
 *        { string_list_data: [{ value: "username", ... }], ... },
 *        { string_list_data: [{ value: "another_user", ... }], ... }
 *    ]}
 *
 * This function handles both formats and normalizes them into a Map of lowercase
 * username -> follow timestamp (Unix seconds, or null if missing)
 *
 * @param {Object} data - The parsed JSON data from Instagram export
 * @param {string} type - Either FILE_TYPE.FOLLOWERS or FILE_TYPE.FOLLOWING
 * @returns {Map<string, number|null>} Map of lowercase usernames to timestamps
 * @throws {Error} If data format is invalid or incompatible
 */
function parseInstagramData(data, type) {
    const usernames = new Map();

    if (!data || typeof data !== 'object') {
        throw new Error('Invalid data format. Expected a JSON object.');
    }

    // Instagram wraps the data in either 'relationships_following' or 'relationships_followers'
    let items = data;
    if (data.relationships_following) {
        items = data.relationships_following;
    } else if (data.relationships_followers) {
        items = data.relationships_followers;
    }

    if (!Array.isArray(items)) {
        throw new Error(`Expected an array of ${type} but received ${typeof items}. Please check that you uploaded the correct Instagram export file.`);
    }

    items.forEach((item, index) => {
        try {
            // Format 1: Username in 'title' field (following.json)
            // Example: { title: "username", href: "...", ... }
            if (item.title && item.title.trim() !== '') {
                usernames.set(item.title.toLowerCase(), item.string_list_data?.[0]?.timestamp ?? null);
            }
            // Format 2: Username in string_list_data[].value (followers.json)
            // Example: { string_list_data: [{ value: "username", ... }], ... }
            else if (item.string_list_data && Array.isArray(item.string_list_data)) {
                item.string_list_data.forEach(user => {
                    if (user.value && typeof user.value === 'string') {
                        usernames.set(user.value.toLowerCase(), user.timestamp ?? null);
                    }
                });
            }
        } catch (itemError) {
            debug.warn(`Skipping invalid item at index ${index}:`, itemError);
        }
    });

    debug.log(`Parsed ${usernames.size} unique usernames`);
    return usernames;
}

function analyzeData() {
    if (!followersData || !followingData) {
        showError('Please upload both files first');
        return;
    }

    debug.log('Followers:', followersData.size);
    debug.log('Following:', followingData.size);

    const notFollowingBack = [...followingData]
        .filter(([user]) => !followersData.has(user))
        .map(([username, timestamp]) => ({ username, timestamp }));
    const notFollowedBack = [...followersData]
        .filter(([user]) => !followingData.has(user))
        .map(([username, timestamp]) => ({ username, timestamp }));

    debug.log('Not following you back:', notFollowingBack.length);
    debug.log('You not following back:', notFollowedBack.length);

    notFollowingBackList = notFollowingBack;
    notFollowedBackList = notFollowedBack;
    renderResults();

    resultsSection.classList.remove('hidden');
    setAnalyzed(true);
    resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function sortUsers(users) {
    const mode = sortSelect.value;
    const byName = (a, b) => a.username.localeCompare(b.username);
    const byDate = dir => (a, b) => {
        if (a.timestamp == null || b.timestamp == null) {
            return (a.timestamp == null) - (b.timestamp == null) || byName(a, b);
        }
        return dir * (a.timestamp - b.timestamp) || byName(a, b);
    };
    const compare = { newest: byDate(-1), oldest: byDate(1), alpha: byName }[mode] || byName;
    return [...users].sort(compare);
}

function formatDate(timestamp) {
    return new Date(timestamp * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function renderVerdict() {
    const n = notFollowingBackList.length;
    const verdict = document.getElementById('verdict');
    verdict.classList.toggle('clear', n === 0);
    verdict.textContent = n === 0
        ? 'Everyone you follow follows you back.'
        : `${n} ${n === 1 ? 'account you follow doesn\'t' : 'accounts you follow don\'t'} follow you back.`;
}

function renderResults() {
    renderVerdict();
    renderList('notFollowingBackList', 'notFollowingBackCount', notFollowingBackList,
        'You followed', 'Nobody to unfollow.');
    renderList('notFollowedBackList', 'notFollowedBackCount', notFollowedBackList,
        'Followed you', 'You follow everyone who follows you.');
}

function renderList(listId, countId, users, datePrefix, emptyMessage) {
    const list = document.getElementById(listId);
    document.getElementById(countId).textContent = users.length;

    list.innerHTML = '';
    if (users.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'empty-state';
        empty.textContent = emptyMessage;
        list.appendChild(empty);
        return;
    }
    sortUsers(users).forEach(user => list.appendChild(createUserItem(user, datePrefix)));
}

function createUserItem({ username, timestamp }, datePrefix) {
    const row = document.createElement('a');
    row.className = 'user-item';
    row.href = `https://www.instagram.com/${encodeURIComponent(username)}`;
    row.target = '_blank';
    row.rel = 'noopener noreferrer';

    const name = document.createElement('span');
    name.className = 'username';
    name.textContent = username;
    row.appendChild(name);

    if (timestamp != null) {
        const date = document.createElement('span');
        date.className = 'user-date';
        date.textContent = formatDate(timestamp);
        date.title = `${datePrefix} ${formatDate(timestamp)}`;
        row.appendChild(date);
    }

    return row;
}
