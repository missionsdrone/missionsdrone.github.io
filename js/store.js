/* Contrôle des données venant de l'extérieur (sauvegarde importée, fichiers joints) */
const Guard = (() => {
  const ID = /^[\w-]{1,64}$/, TIME = /^\d{2}:\d{2}(:\d{2})?$/;
  const COLS = ['pilots', 'drones', 'docs', 'missions', 'flights', 'contacts'];
  const NUMS = { drones: ['mtom', 'maxWind', 'endurance', 'flightHours', 'maintenanceEvery'], missions: ['maxHeight', 'maxDistance'], flights: ['minutes', 'sorties', 'maxHeight'] };
  const TIMES = { missions: ['startTime', 'endTime'], flights: ['takeoff', 'landing'] };
  const REFS = ['pilotId', 'droneId', 'missionId', 'fileId'];
  const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
  const num = (v) => { if (v === '' || v === null || v === undefined) return v; const n = Number(v); return typeof v !== 'object' && Number.isFinite(n) ? n : ''; };

  /* Lien web sûr (http ou https), sinon chaîne vide */
  const url = (u) => { try { return /^https?:$/.test(new URL(String(u)).protocol) ? String(u) : ''; } catch (e) { return ''; } };

  // Copie sans les clés qui modifient les objets JavaScript
  const strip = (v) => Array.isArray(v) ? v.map(strip) : isObj(v)
    ? Object.fromEntries(Object.entries(v).filter(([k]) => !['__proto__', 'constructor', 'prototype'].includes(k)).map(([k, x]) => [k, strip(x)])) : v;

  const zoneOk = (z) => isObj(z) && isObj(z.geometry) && z.geometry.type === 'Polygon' && Array.isArray(z.geometry.coordinates) && z.geometry.coordinates.length > 0
    && z.geometry.coordinates.every(r => Array.isArray(r) && r.length > 3 && r.every(p => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite)));

  function weather(w) {
    if (!isObj(w) || !isObj(w.hourly) || !isObj(w.daily)) return null;
    const H = {}, D = {};
    for (const [k, a] of Object.entries(w.hourly)) if (k !== 'time' && Array.isArray(a)) H[k] = a.map(x => typeof x === 'number' ? x : null);
    for (const k of ['sunrise', 'sunset']) { const a = w.daily[k]; if (!Array.isArray(a) || !/^[\dT:-]{10,25}$/.test(a[0])) return null; D[k] = [a[0]]; }
    return { hourly: H, daily: D };
  }
  function analysis(a) {
    if (!isObj(a)) return undefined;
    if (a.weather) a.weather = weather(a.weather);
    if (a.contacts !== undefined) a.contacts = (Array.isArray(a.contacts) ? a.contacts : []).filter(isObj).map(c => ({ ...c, website: url(c.website) }));
    if (a.sensitive !== undefined) a.sensitive = (Array.isArray(a.sensitive) ? a.sensitive : []).filter(isObj).map(o => {
      ['d', 'lat', 'lon'].forEach(k => { if (k in o && typeof o[k] !== 'number') delete o[k]; });
      if (o.icao && !/^[A-Z0-9]{2,8}$/i.test(o.icao)) o.icao = '';
      return o;
    });
    return a;
  }

  /* Données d'une sauvegarde : renvoie une copie contrôlée, ou lève une erreur si le fichier n'est pas une sauvegarde valide */
  function data(src) {
    if (!isObj(src) || !['operator', ...COLS].some(k => k in src)) throw new Error('Format de sauvegarde inconnu');
    const d = strip(src);
    for (const col of COLS) {
      if (d[col] === undefined) continue;
      if (!Array.isArray(d[col])) throw new Error('Liste invalide : ' + col);
      d[col].forEach(o => {
        if (!isObj(o) || typeof o.id !== 'string' || !ID.test(o.id)) throw new Error('Identifiant invalide : ' + col);
        REFS.forEach(k => { if (o[k] && !ID.test(o[k])) o[k] = ''; });
        (NUMS[col] || []).forEach(k => { if (k in o) o[k] = num(o[k]); });
        (TIMES[col] || []).forEach(k => { if (o[k] && !TIME.test(o[k])) o[k] = ''; });
        if (col === 'docs') { if (o.url) o.url = url(o.url); if (o.linkedTo && !/^(pilot|drone):[\w-]{1,64}$/.test(o.linkedTo)) o.linkedTo = ''; }
        if (col === 'contacts' && o.website) o.website = url(o.website);
        if (col === 'missions') {
          if (o.zone && !zoneOk(o.zone)) { o.zone = null; delete o.analysis; }
          if (o.analysis) { o.analysis = analysis(o.analysis); if (!o.analysis) delete o.analysis; }
          ['steps', 'checklist', 'pieces'].forEach(k => { if (k in o && !isObj(o[k])) o[k] = {}; });
          Object.keys(o.pieces || {}).forEach(k => { if (!ID.test(o.pieces[k])) delete o.pieces[k]; });
        }
      });
    }
    if (d.operator !== undefined && !isObj(d.operator)) throw new Error('Exploitant invalide');
    if (d.operator && d.operator.signatureImg && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(d.operator.signatureImg)) delete d.operator.signatureImg;
    return d;
  }

  /* Type réel d'un fichier, lu dans son contenu (ni le nom ni le type annoncé ne sont fiables). '' = non accepté */
  async function fileType(blob) {
    const b = new Uint8Array(await blob.slice(0, 1024).arrayBuffer()); const s = String.fromCharCode(...b);
    if (s.includes('%PDF-')) return 'application/pdf';
    if (s.startsWith('\xFF\xD8\xFF')) return 'image/jpeg';
    if (s.startsWith('\x89PNG\r\n\x1A\n')) return 'image/png';
    if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'image/webp';
    return '';
  }
  return { data, url, fileType, isId: (v) => ID.test(v), ACCEPT: '.pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp' };
})();

/* Stockage local : entités en localStorage, fichiers en IndexedDB */
const Store = (() => {
  const KEY = window.OSD_STORE_KEY || 'osd-data-v1'; // clé distincte pour la page de tests
  const empty = { pilots: [], drones: [], docs: [], missions: [], flights: [], contacts: [], operator: {} };
  let data;
  try { data = Object.assign({}, empty, JSON.parse(localStorage.getItem(KEY) || '{}')); }
  catch (e) { data = { ...empty }; }

  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch (e) { UI && UI.toast('Stockage local indisponible'); } };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  const api = {
    all: (col) => data[col] || [],
    _ensure: (col) => (data[col] = data[col] || []),
    get: (col, id) => (data[col] || []).find(x => x.id === id),
    upsert(col, obj) {
      api._ensure(col);
      if (!obj.id) { obj.id = uid(); obj.createdAt = new Date().toISOString(); data[col].push(obj); }
      else { const i = data[col].findIndex(x => x.id === obj.id); i >= 0 ? data[col][i] = obj : data[col].push(obj); }
      obj.updatedAt = new Date().toISOString();
      save(); return obj;
    },
    remove(col, id) { data[col] = data[col].filter(x => x.id !== id); save(); },
    operator: () => data.operator || {},
    setOperator(o) { data.operator = o; save(); },
    exportJSON: () => JSON.stringify(data, null, 2),
    importJSON(txt) { const d = Guard.data(JSON.parse(txt)); data = Object.assign({}, empty, d); save(); },
    /* Sauvegarde complète : données + fichiers joints (encodés en base64) */
    async exportFull() {
      const files = {};
      for (const doc of data.docs || []) {
        if (!doc.fileId) continue;
        const b = await api.getFile(doc.fileId); if (!b) continue;
        const buf = new Uint8Array(await b.arrayBuffer()); let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        files[doc.fileId] = { type: b.type || doc.fileType || '', data: btoa(s) };
      }
      return JSON.stringify({ format: 'osd-backup-1', exportedAt: new Date().toISOString(), data, files });
    },
    async importFull(txt) {
      const j = JSON.parse(txt);
      const full = !!j && j.format === 'osd-backup-1';
      const clean = Guard.data(full ? j.data : j); // sinon : ancien format (données seules)
      // Tout est contrôlé avant la première écriture : un fichier refusé ne change rien
      const files = [];
      for (const [id, f] of Object.entries((full && j.files) || {})) {
        if (!Guard.isId(id)) throw new Error('Identifiant de fichier invalide');
        const bin = atob(f.data); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        files.push([id, new Blob([u], { type: await Guard.fileType(new Blob([u])) || 'application/octet-stream' })]);
      }
      for (const [id, b] of files) await api.putFile(id, b);
      data = Object.assign({}, empty, clean);
      save();
    },
    uid
  };

  // --- IndexedDB pour les pièces jointes ---
  let dbp;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('osd-files', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  api.putFile = async (id, blob) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('files', 'readwrite'); t.objectStore('files').put(blob, id); t.oncomplete = res; t.onerror = () => rej(t.error); }); };
  api.getFile = async (id) => { const d = await db(); return new Promise((res, rej) => { const r = d.transaction('files').objectStore('files').get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); };
  api.delFile = async (id) => { const d = await db(); return new Promise(res => { const t = d.transaction('files', 'readwrite'); t.objectStore('files').delete(id); t.oncomplete = res; }); };
  return api;
})();
