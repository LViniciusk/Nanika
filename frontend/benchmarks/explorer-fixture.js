import { createApp } from 'vue';
import DriveFileList from '../src/widgets/drive-explorer/ui/DriveFileList.vue';
import { createDriveState } from '../src/entities/drive-entry/model/drive-state';
import '../src/app/styles/main.css';

const state = createDriveState();
state.displayMode.value = 'grid';
state.sortColumn.value = 'name';
state.sortDirection.value = 'asc';
createApp(DriveFileList, { state }).mount('#root');
window.explorer = {
  state,
  tick: () =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    ),
  fill(size) {
    state.entries.value = Array.from({ length: size }, (_, i) => ({
      id: i + 1,
      kind: 'file',
      parentId: null,
      encryptedName: 'enc' + i,
      decryptedName: 'file-' + String(i + 1).padStart(6, '0') + '.txt',
      sizeBytes: 1024,
    }));
  },
};
