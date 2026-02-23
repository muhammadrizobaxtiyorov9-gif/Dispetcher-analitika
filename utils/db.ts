
import { initializeApp } from 'firebase/app';
import { 
  getFirestore, doc, setDoc, getDoc, collection, getDocs, deleteDoc, query, orderBy, onSnapshot, 
  enableIndexedDbPersistence, runTransaction, setLogLevel,
  DocumentSnapshot, QuerySnapshot, DocumentData 
} from 'firebase/firestore';
import { DailyReport, AppSettings, Wagon, Station, MapPoint, MtuRegion, AdminUser } from '../types';
import { logger } from './logger'; // Import logger

// --- CONFIGURATION FROM .ENV ---
const API_URL = process.env.VITE_API_URL || 'http://localhost:3001/api';
const USE_LOCAL_BACKEND = process.env.VITE_USE_LOCAL_BACKEND === 'true';

// --- FIREBASE CONFIGURATION ---
const firebaseConfig = {
  apiKey: "AIzaSyDa0NpM85dNSHiV8Bc_7Zhk94zwf-_6Vjk",
  authDomain: "railway-app-95390.firebaseapp.com",
  projectId: "railway-app-95390",
  storageBucket: "railway-app-95390.firebasestorage.app",
  messagingSenderId: "397194105094",
  appId: "1:397194105094:web:43b168e5aa0532c2f70e87",
  measurementId: "G-3KLPST7J1E"
};

// Initialize Firebase Conditionally
let app: any = null;
let db: any = null;

if (!USE_LOCAL_BACKEND) {
  try {
    // Suppress Firestore warnings (fixes circular JSON crashes in some console wrappers and hides deprecation warnings)
    setLogLevel('error');

    app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    console.log("[Firebase] Initialized successfully. Backend is active.");
    
    // Legacy persistence initialization (Compatible with gstatic imports)
    enableIndexedDbPersistence(db).catch((err) => {
        if (err.code === 'failed-precondition') {
            console.warn('Persistence failed: Multiple tabs open');
        } else if (err.code === 'unimplemented') {
            console.warn('Persistence failed: Browser not supported');
        }
    });
  } catch (e) {
    // Only log the message string to avoid circular error in logger
    console.warn("Firebase initialization failed (Offline mode active):", String(e));
  }
}

// --- HELPER: ROBUST DEEP CLEAN (Sanitizes data for DB/Storage) ---
const deepClean = (obj: any, visited = new WeakSet()): any => {
  // 1. Primitives
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  // 2. Dates
  if (obj instanceof Date) {
    if (isNaN(obj.getTime())) return null;
    return obj.toISOString();
  }
  
  // Handle Firestore Timestamps if they somehow leak in
  if (obj && typeof obj === 'object' && typeof obj.toDate === 'function') {
      return obj.toDate().toISOString();
  }

  // 3. Circular Reference Check
  if (visited.has(obj)) {
    return null; 
  }
  visited.add(obj);

  // 4. Arrays
  if (Array.isArray(obj)) {
    return obj.map(item => deepClean(item, visited));
  }

  // 5. Complex Object Filtering (Firestore internals, DOM nodes, etc.)
  // We strictly allow only plain Objects (constructor.name === 'Object' or null prototype).
  if (obj.constructor && obj.constructor.name !== 'Object') {
      return undefined;
  }
  
  // Specific checks for DOM or Leaflet just in case constructor check was bypassed
  if (obj._leaflet_id !== undefined || (obj.nodeType && typeof obj.cloneNode === 'function')) {
      return undefined;
  }

  // 6. Plain Object Copy
  const result: any = {};
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (key.startsWith('_') || key.startsWith('$')) continue; // Skip internal keys
      const val = deepClean(obj[key], visited);
      if (val !== undefined) {
        result[key] = val;
      }
    }
  }
  return result;
};

const safeStringify = (data: any): string => {
  try {
    const cleaned = deepClean(data);
    const str = JSON.stringify(cleaned);
    return str === undefined ? "{}" : str;
  } catch (e) {
    console.warn("JSON Stringify Failed:", String(e));
    return "{}";
  }
};

// --- INTERNAL EVENT BUS ---
type EventType = 'reports' | 'settings' | 'admins';
const listeners: Record<EventType, Array<() => void>> = {
  reports: [],
  settings: [],
  admins: []
};

const notifyChange = (type: EventType) => {
  listeners[type].forEach(cb => cb());
};

const subscribeToLocalChanges = (type: EventType, callback: () => void) => {
  listeners[type].push(callback);
  return () => {
    listeners[type] = listeners[type].filter(cb => cb !== callback);
  };
};

// --- LOCAL STORAGE HELPERS ---
const LS = {
  SETTINGS: 'uty_map_config',
  ADMINS: 'uty_admins_list',
  
  saveSettings: (data: any) => {
    try {
      localStorage.setItem(LS.SETTINGS, safeStringify(data));
    } catch (e) {}
  },
  getSettings: () => {
    try {
      const d = localStorage.getItem(LS.SETTINGS);
      if (d) return JSON.parse(d);
      return null;
    } catch (e) { return null; }
  },
  
  getAdmins: () => {
    try {
      const d = localStorage.getItem(LS.ADMINS);
      return d ? JSON.parse(d) : [];
    } catch (e) { return []; }
  },
  
  saveAdmin: (user: any) => {
    try {
      const admins = LS.getAdmins();
      const filtered = admins.filter((a: any) => a.username !== user.username);
      filtered.push(user);
      localStorage.setItem(LS.ADMINS, safeStringify(filtered));
    } catch (e) {}
  },

  deleteAdmin: (username: string) => {
     try {
       const admins = LS.getAdmins().filter((a: any) => a.username !== username);
       localStorage.setItem(LS.ADMINS, safeStringify(admins));
     } catch (e) {}
  }
};

const withTimeout = <T>(promise: Promise<T>, ms: number = 3000): Promise<T> => {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Firestore operation timed out after ${ms}ms`));
        }, ms);
        promise.then(v => { clearTimeout(timer); resolve(v); }).catch(r => { clearTimeout(timer); reject(r); });
    });
};

// --- API FUNCTIONS (HYBRID STRATEGY WITH TRANSACTION) ---

export const saveDailyReport = async (date: string, newRawData: string, newWagons: Wagon[], stations: Station[]): Promise<{ success: boolean, backendSaved: boolean, report?: any, message?: string }> => {
  const cleanDate = date.trim();
  const timestamp = Date.now();

  // Helper to ensure consistent minification
  const toMinified = (w: any) => ({
    s: w.s ?? w.sequence ?? 0,
    n: w.n ?? w.number ?? "",
    o: w.o ?? w.operationCode ?? "",
    w: w.w ?? w.cargoWeight ?? 0,
    st: w.st ?? w.stationCode ?? "",
    c: w.c ?? w.cargoCode ?? "",
    ep: w.ep ?? w.entryPointId ?? (w.entryPoint ? (w.entryPoint.fullCode || w.entryPoint.id) : null),
    ti: w.ti ?? w.trainIndex ?? "",
    ad: w.ad ?? w.arrivalDate ?? undefined
  });

  const minifiedNewWagons = newWagons.map(toMinified);

  const fullPayload = {
    date: cleanDate,
    rawData: newRawData || "",
    wagons: minifiedNewWagons,
    timestamp
  };

  // Improved Merge Logic: Composite Key to preserve history/movements
  // AND enforces minification on all wagons
  const mergeWagons = (oldWagons: any[], newWagons: any[]) => {
      const map = new Map<string, any>();
      // Key: Number + Station + TrainIndex (to allow same wagon in different contexts)
      const getKey = (w: any) => `${w.n}_${w.st}_${w.ti || ''}`;

      oldWagons.forEach(w => { 
          const min = toMinified(w);
          if (min.n) map.set(getKey(min), min); 
      });
      newWagons.forEach(w => { 
          const min = toMinified(w);
          if (min.n) map.set(getKey(min), min); 
      });
      return Array.from(map.values());
  };

  const mergeRawData = (oldRaw: string, newRaw: string) => {
      if (!oldRaw) return newRaw;
      if (!newRaw) return oldRaw;
      
      // Normalize to check for duplicates
      const normalizedNew = newRaw.trim();
      if (oldRaw.includes(normalizedNew)) {
          console.log("[Merge] Duplicate raw data block detected, skipping append.");
          return oldRaw;
      }
      
      return oldRaw + "\n\n--- MERGED [" + new Date().toLocaleTimeString() + "] ---\n" + newRaw;
  };

  // --- PRIMARY SAVE STRATEGY: BACKEND ---
  let backendSaved = false;
  let finalReport: any = fullPayload;
  let errorMessage = "";

  try {
    if (USE_LOCAL_BACKEND) {
        let existingData: any = {};
        try {
            const res = await fetch(`${API_URL}/reports/${cleanDate}`);
            if (res.ok) existingData = await res.json();
        } catch (e) {}

        const mergedPayload = {
            date: cleanDate,
            rawData: mergeRawData(existingData.rawData || "", newRawData),
            wagons: mergeWagons(existingData.wagons || [], minifiedNewWagons),
            timestamp
        };

        const res = await fetch(`${API_URL}/reports`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: safeStringify(mergedPayload)
        });
        
        if (!res.ok) throw new Error("Local Server Error");
        
        console.log(`[Backend] Report for ${cleanDate} saved successfully.`);
        backendSaved = true;
        finalReport = mergedPayload;
        
    } else if (db) {
        const docRef = doc(db, "reports", cleanDate);
        
        try {
            await withTimeout(runTransaction(db, async (transaction) => {
                const sfDoc = await transaction.get(docRef);
                
                let finalWagons = minifiedNewWagons;
                let finalRawData = newRawData;

                if (sfDoc.exists()) {
                    const data = sfDoc.data();
                    finalWagons = mergeWagons(data.wagons || [], minifiedNewWagons);
                    finalRawData = mergeRawData(data.rawData || "", newRawData);
                }

                const cleanPayload = deepClean({
                    date: cleanDate,
                    rawData: finalRawData,
                    wagons: finalWagons,
                    timestamp
                });

                transaction.set(docRef, cleanPayload);
                finalReport = cleanPayload;
            }), 10000); 
            
            console.log(`[Firebase] Transactional Save ${cleanDate} Success`);
            backendSaved = true;
        } catch (txError) {
            console.warn(`[Firebase] Transaction failed, trying fallback.`);
            errorMessage = String(txError);
            
            try {
                // FALLBACK STRATEGY: Read-Modify-Write (Non-Atomic)
                const docSnap = await getDoc(docRef);
                
                let finalWagons = fullPayload.wagons; 
                let finalRawData = fullPayload.rawData;

                if (docSnap.exists()) {
                    const serverData = docSnap.data();
                    finalWagons = mergeWagons(serverData.wagons || [], fullPayload.wagons);
                    finalRawData = mergeRawData(serverData.rawData || "", fullPayload.rawData);
                }

                const mergedPayload = deepClean({
                    ...fullPayload,
                    wagons: finalWagons,
                    rawData: finalRawData,
                    timestamp: Date.now()
                });

                await setDoc(docRef, mergedPayload);
                console.log(`[Firebase] Fallback Save ${cleanDate} SUCCESS`);
                finalReport = mergedPayload; 
                backendSaved = true;

            } catch (fallbackError) {
                console.warn("Fallback Read-Modify-Write failed, forcing blind write.", fallbackError);
                await setDoc(docRef, deepClean(fullPayload));
                backendSaved = true;
            }
        }
    }
  } catch (error) {
    const safeErrorMsg = error instanceof Error ? error.message : String(error);
    console.warn(`[Save Error] ${safeErrorMsg}`);
    errorMessage = safeErrorMsg;
    backendSaved = false;
  }

  // Notify listeners of the change
  if (backendSaved) {
      notifyChange('reports');
  }

  return { 
      success: backendSaved, 
      backendSaved, 
      report: finalReport,
      message: errorMessage
  };
};

export const getReportByDate = async (date: string): Promise<DailyReport | undefined> => {
  let finalData: any = null;
  const cleanDate = date.trim();

  // 1. Try Fetching from Backend
  try {
    if (USE_LOCAL_BACKEND) {
        const res = await fetch(`${API_URL}/reports/${cleanDate}`);
        if (res.ok) finalData = await res.json();
    } else if (db) {
        const docSnap = await withTimeout(getDoc(doc(db, "reports", cleanDate))) as DocumentSnapshot<DocumentData>;
        if (docSnap.exists()) finalData = docSnap.data();
    }
  } catch (error) {
    console.warn(`[Load Info] Backend load failed.`);
  }

  if (finalData) {
    // Robust Un-Minification
    const unMinifiedWagons = (finalData.wagons || []).map((w: any) => ({
      sequence: w.s ?? w.sequence ?? 0,
      number: w.n ?? w.number ?? "",
      operationCode: w.o ?? w.operationCode ?? "",
      cargoWeight: w.w ?? w.cargoWeight ?? 0,
      stationCode: w.st ?? w.stationCode ?? "",
      cargoCode: w.c ?? w.cargoCode ?? "",
      entryPointId: w.ep ?? w.entryPointId ?? null,
      trainIndex: w.ti ?? w.trainIndex ?? "",
      arrivalDate: w.ad || w.arrivalDate || undefined
    }));

    return {
      date: finalData.date,
      rawData: finalData.rawData || "",
      wagons: unMinifiedWagons, 
      stations: [],
      timestamp: finalData.timestamp || Date.now()
    } as DailyReport;
  }
  return undefined;
};

export const getReportsInRange = async (startDate: string, endDate: string): Promise<DailyReport[]> => {
  const reports: DailyReport[] = [];
  const start = new Date(startDate);
  const end = new Date(endDate);
  
  const datesToFetch: string[] = [];
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      datesToFetch.push(d.toISOString().split('T')[0]);
  }

  for (const date of datesToFetch) {
      const report = await getReportByDate(date);
      if (report) reports.push(report);
  }
  return reports;
};

export const getReportDates = async (): Promise<string[]> => {
  const dates = new Set<string>();
  
  // Get Backend Dates
  try {
    if (USE_LOCAL_BACKEND) {
        const res = await fetch(`${API_URL}/reports`);
        if (res.ok) {
            const list = await res.json();
            list.forEach((item: any) => dates.add(item.date));
        }
    } else if (db) {
        const snapshot = await withTimeout(getDocs(collection(db, "reports"))) as QuerySnapshot<DocumentData>;
        snapshot.docs.forEach(doc => dates.add(doc.id));
    }
  } catch (error) {
      console.warn("Backend date fetch failed.");
  }
  
  return Array.from(dates).sort().reverse();
};

export const getAllReports = async (): Promise<DailyReport[]> => {
  const reportsMap = new Map<string, DailyReport>();

  // Load Backend Reports
  try {
    if (USE_LOCAL_BACKEND) {
        const res = await fetch(`${API_URL}/reports`);
        if (res.ok) {
            const list = await res.json();
            list.forEach((l: any) => {
                reportsMap.set(l.date, {
                    date: l.date,
                    timestamp: l.timestamp || Date.now(),
                    wagons: [],
                    rawData: "",
                    stations: [],
                    wagonCount: l.wagonCount || 0,
                    totalWeight: 0
                });
            });
        }
    } else if (db) {
        const q = query(collection(db, "reports"), orderBy("date", "desc"));
        const snapshot = await withTimeout(getDocs(q)) as QuerySnapshot<DocumentData>;
        snapshot.docs.forEach(doc => {
            const data = doc.data();
            reportsMap.set(doc.id, {
                date: doc.id, 
                timestamp: data.timestamp || Date.now(),
                wagons: [],
                rawData: "",
                stations: [],
                wagonCount: data.wagons?.length || 0,
                totalWeight: 0
            });
        });
    }
  } catch (error) {
    // Silent fail
  }

  return Array.from(reportsMap.values()).sort((a, b) => b.date.localeCompare(a.date));
};

export const subscribeToReports = (onUpdate: (reports: DailyReport[]) => void): () => void => {
  const refresh = () => getAllReports().then(onUpdate);
  const unsubscribeLocal = subscribeToLocalChanges('reports', refresh);
  let unsubscribeRemote = () => {};

  if (USE_LOCAL_BACKEND) {
    refresh(); 
    const interval = setInterval(refresh, 5000); 
    unsubscribeRemote = () => clearInterval(interval);
  } else if (db) {
    try {
        const q = query(collection(db, "reports"), orderBy("date", "desc"));
        unsubscribeRemote = onSnapshot(q, {
          next: (snapshot) => {
            const reports = snapshot.docs.map(doc => {
              const data = doc.data();
              return {
                date: doc.id, 
                timestamp: data.timestamp || Date.now(),
                wagons: [],
                rawData: "",
                stations: [],
                wagonCount: data.wagons?.length || 0,
                totalWeight: 0
              } as unknown as DailyReport;
            });
            onUpdate(reports);
          },
          error: (e) => {
            console.warn("Report Subscription Error:", String(e));
            refresh();
          }
        });
    } catch (e) { refresh(); }
  } else { refresh(); }
  
  return () => { unsubscribeLocal(); unsubscribeRemote(); };
};

export const deleteReport = async (date: string): Promise<{ success: boolean, message?: string }> => {
  const cleanDate = date.trim();

  try {
    if (USE_LOCAL_BACKEND) {
        const res = await fetch(`${API_URL}/reports/${cleanDate}`, { method: 'DELETE' });
        if (!res.ok) throw new Error("Backend delete failed");
    } else if (db) {
        await withTimeout(deleteDoc(doc(db, "reports", cleanDate)));
    }
    notifyChange('reports');
    return { success: true };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
};

// --- SETTINGS & ADMIN ---
export const saveMapSettings = async (mapPoints: MapPoint[], mtuRegions: MtuRegion[]) => {
  const cleanPoints = mapPoints.map(p => ({
    id: String(p.id),
    name: String(p.name),
    lat: Number(p.lat),
    lng: Number(p.lng),
    region: String(p.region)
  }));
  const cleanRegions = mtuRegions.map(r => ({
    id: String(r.id),
    name: String(r.name),
    color: String(r.color),
    points: (r.points || []).map((pt: any) => {
        let lat, lng;
        if (Array.isArray(pt)) { lat = pt[0]; lng = pt[1]; } 
        else if (typeof pt === 'object' && pt !== null) { lat = pt.lat; lng = pt.lng; }
        return { lat: Number(lat), lng: Number(lng) };
    }).filter(pt => !isNaN(pt.lat) && !isNaN(pt.lng))
  }));

  const payload = { id: 'map_config', mapPoints: cleanPoints, mtuRegions: cleanRegions };
  LS.saveSettings(payload);
  notifyChange('settings');
  
  try { 
      const cleanPayload = deepClean(payload);
      if (USE_LOCAL_BACKEND) {
          await fetch(`${API_URL}/settings`, { method: 'POST', body: safeStringify(cleanPayload) });
      } else if (db) {
          setDoc(doc(db, "settings", "map_config"), cleanPayload).catch(() => {}); 
      }
  } catch (e: any) {}
  return true;
};

export const loadMapSettings = async (): Promise<AppSettings | undefined> => {
  let data: AppSettings | undefined = undefined;
  try {
    if (USE_LOCAL_BACKEND) {
        const res = await fetch(`${API_URL}/settings`);
        if (res.ok) data = await res.json();
    } else if (db) {
        const docSnap = await withTimeout(getDoc(doc(db, "settings", "map_config"))) as DocumentSnapshot<DocumentData>;
        if (docSnap.exists()) data = docSnap.data() as AppSettings;
    }
  } catch (e) {}
  
  if (!data) data = LS.getSettings();
  if (data) {
       const sanitizePoints = (points: any[]) => (points || []).map((p: any) => [Number(p[0] || p.lat), Number(p[1] || p.lng)] as [number, number]).filter((p: number[]) => !isNaN(p[0]) && !isNaN(p[1]));
       data.mapPoints = (data.mapPoints || []).filter((p: any) => !isNaN(Number(p.lat)) && !isNaN(Number(p.lng)));
       data.mtuRegions = (data.mtuRegions || []).map((r: any) => ({ ...r, points: sanitizePoints(r.points) }));
       return data;
  }
  return undefined;
};

export const subscribeToSettings = (onUpdate: (settings: AppSettings) => void): () => void => {
  const refresh = () => loadMapSettings().then(s => s && onUpdate(s));
  const unsubscribeLocal = subscribeToLocalChanges('settings', refresh);
  let unsubscribeRemote = () => {};

  if (USE_LOCAL_BACKEND) {
    refresh(); const interval = setInterval(refresh, 5000); unsubscribeRemote = () => clearInterval(interval);
  } else if (db) {
    try {
        unsubscribeRemote = onSnapshot(doc(db, "settings", "map_config"), {
          next: (snap) => {
            if (snap.exists()) {
                const data = snap.data() as AppSettings;
                // re-sanitize if needed
                const sanitizePoints = (points: any[]) => (points || []).map((p: any) => [Number(p[0] || p.lat), Number(p[1] || p.lng)] as [number, number]).filter((p: number[]) => !isNaN(p[0]) && !isNaN(p[1]));
                data.mapPoints = (data.mapPoints || []).filter((p: any) => !isNaN(Number(p.lat)) && !isNaN(Number(p.lng)));
                data.mtuRegions = (data.mtuRegions || []).map((r: any) => ({ ...r, points: sanitizePoints(r.points) }));
                onUpdate(data); 
            }
          }, error: () => refresh()
        });
    } catch (e) { refresh(); }
  } else { refresh(); }
  return () => { unsubscribeLocal(); unsubscribeRemote(); };
};

const DEFAULT_ADMIN: AdminUser = { username: 'admin', addedAt: Date.now(), deviceInfo: 'System', lastLogin: Date.now() };

export const verifyAdmin = async (username: string, pass: string, deviceInfo: string): Promise<boolean> => {
  if (USE_LOCAL_BACKEND) {
      const localAdmins = LS.getAdmins();
      const found = localAdmins.find((a: any) => a.username === username && a.password === pass);
      if (found) return true;
      if (username === 'admin' && pass === 'admin' && localAdmins.length === 0) return true;
      return false;
  }

  try {
     if (db) {
         const docRef = doc(db, "admins", username);
         const docSnap = await withTimeout(getDoc(docRef), 3000) as DocumentSnapshot<DocumentData>;
         if (docSnap.exists() && docSnap.data()?.password === pass) {
            setDoc(docRef, { lastLogin: Date.now(), deviceInfo }, { merge: true }).catch(() => {});
            return true;
         } else if (username === 'admin' && pass === 'admin') {
             const adminsSnap = await getDocs(collection(db, "admins"));
             if (adminsSnap.empty) {
                 await setDoc(docRef, { ...DEFAULT_ADMIN, password: 'admin' });
                 return true;
             }
         }
     } else {
         const localAdmins = LS.getAdmins();
         const found = localAdmins.find((a: any) => a.username === username && a.password === pass);
         if (found) return true;
         if (username === 'admin' && pass === 'admin' && localAdmins.length === 0) return true;
     }
  } catch (e) {}
  return false;
};

export const getAdmins = async (): Promise<AdminUser[]> => {
  if (!USE_LOCAL_BACKEND && db) {
      try {
        const snapshot = await withTimeout(getDocs(collection(db, "admins"))) as QuerySnapshot<DocumentData>;
        if (!snapshot.empty) return snapshot.docs.map(d => d.data() as AdminUser);
      } catch (e) {}
  }
  const local = LS.getAdmins();
  return local.length === 0 ? [DEFAULT_ADMIN] : local;
};

export const subscribeToAdmins = (onUpdate: (admins: AdminUser[]) => void): () => void => {
  const refresh = () => getAdmins().then(onUpdate);
  const unsubscribeLocal = subscribeToLocalChanges('admins', refresh);
  let unsubscribeRemote = () => {};

  if (USE_LOCAL_BACKEND) {
    refresh(); const interval = setInterval(refresh, 5000); unsubscribeRemote = () => clearInterval(interval);
  } else if (db) {
    try {
        unsubscribeRemote = onSnapshot(collection(db, "admins"), {
          next: (snap) => onUpdate(snap.docs.map(d => d.data() as AdminUser)),
          error: () => refresh()
        });
    } catch (e) { refresh(); }
  } else { refresh(); }
  return () => { unsubscribeLocal(); unsubscribeRemote(); };
};

export const addAdmin = async (admin: AdminUser, pass: string): Promise<boolean> => {
  LS.saveAdmin({ ...admin, password: pass });
  notifyChange('admins');
  
  if (!USE_LOCAL_BACKEND && db) {
      try { await withTimeout(setDoc(doc(db, "admins", admin.username), { ...admin, password: pass })); } catch (e) {}
  }
  return true;
};

export const deleteAdmin = async (username: string): Promise<boolean> => {
  LS.deleteAdmin(username);
  notifyChange('admins');
  if (!USE_LOCAL_BACKEND && db) {
      try { await withTimeout(deleteDoc(doc(db, "admins", username))); } catch (e) {}
  }
  return true;
};
