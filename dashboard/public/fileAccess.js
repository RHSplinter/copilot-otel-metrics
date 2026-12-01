/* Only the user-approved file handle is stored, never telemetry contents. */
(function () {
  'use strict';

  function savedHandle(mode, handle) {
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open('copilot-otel-dashboard', 1);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new Error('File storage is blocked by another dashboard tab. Close it and retry.'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        try {
          const transaction = db.transaction('files', mode);
          const store = transaction.objectStore('files');
          const operation = mode === 'readonly' ? store.get('source')
            : handle ? store.put(handle, 'source') : store.delete('source');
          transaction.oncomplete = () => { db.close(); resolve(operation.result); };
          transaction.onabort = () => { db.close(); reject(transaction.error || new Error('File storage transaction aborted.')); };
        } catch (error) {
          db.close();
          reject(error);
        }
      };
    });
  }

  window.FileAccess = {
    restore: () => savedHandle('readonly'),
    remember: handle => savedHandle('readwrite', handle),
  };
})();
