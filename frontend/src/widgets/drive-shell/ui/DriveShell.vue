<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { useDialogFocus } from '@/shared/ui/useDialogFocus';
import { RouterLink } from 'vue-router';
import {
  driveState as defaultDriveState,
  type DriveState,
  type StorageTarget,
} from '@/entities/drive-entry/model/drive-state';
import { authState } from '@/entities/session/model/auth-state';
import { authSession } from '@/entities/session/api/auth-session';
import type { LinkedGoogleAccount } from '@/entities/storage/model/google-drive';
import { formatBytes } from '@/shared/utils/format-bytes';
import { isSafeAvatarUrl } from '@/shared/utils/safe-media';
import CommandPalette, {
  type PaletteCommand,
} from '@/features/command-palette/ui/CommandPalette.vue';
import { canStartDragRectangle, useDragRectangle } from '@/shared/ui/useDragRectangle';
import FileTypeIcon from '@/shared/ui/FileTypeIcon.vue';
import {
  clearDraggedDriveEntries,
  draggedDriveEntries,
} from '@/features/file-operations/model/drive-drag';
import { appConfig } from '@/shared/config/app-config';

interface Props {
  state?: DriveState;
  locked?: boolean;
  pubshareActive?: boolean;
  pubshareState?: DriveState | null;
  kasumiActive?: boolean;
  kasumiState?: DriveState | null;
  kasumiUnlocked?: boolean;
  kasumiBrowsing?: boolean;
  publicMode?: boolean;
  settingsAvailable?: boolean;
  computerActive?: boolean;
  computerCanGoBack?: boolean;
  computerCanGoForward?: boolean;
  computerCanGoUp?: boolean;
  computerHasTarget?: boolean;
  computerPath?: Array<{ id: number | string | null; name: string; current: boolean }>;
}

const props = withDefaults(defineProps<Props>(), {
  state: () => defaultDriveState,
  locked: false,
  pubshareActive: false,
  pubshareState: null,
  kasumiActive: false,
  kasumiState: null,
  kasumiUnlocked: false,
  kasumiBrowsing: false,
  publicMode: false,
  settingsAvailable: false,
  computerActive: false,
  computerCanGoBack: false,
  computerCanGoForward: false,
  computerCanGoUp: false,
  computerHasTarget: false,
  computerPath: () => [],
});

const showKasumiNav = appConfig.capabilities.kasumiVaultViewer;
const brandLogoSrc = '/nanika-licenca-favicon-transparente.png';
const {
  dragging: drawingRectangle,
  style: dragRectangleStyle,
  start: startDragRectangle,
  stop: stopDragRectangle,
} = useDragRectangle();

function onWorkspaceMouseDown(event: MouseEvent): void {
  if (!canStartDragRectangle(event) || !(event.target instanceof Element)) return;
  if (
    event.target.closest(
      '.file-list-container, .dialog-backdrop, .modal-backdrop, [role="dialog"], ' +
        'button, a, input, select, textarea, label, [contenteditable], [role="button"]',
    )
  )
    return;
  startDragRectangle(event);
}

watch(
  () => [
    props.computerActive,
    props.computerHasTarget,
    props.pubshareActive,
    props.kasumiActive,
    props.kasumiBrowsing,
  ],
  stopDragRectangle,
);

const emit = defineEmits<{
  unlock: [opener?: HTMLElement];
  lock: [];
  'create-folder': [opener?: HTMLElement];
  'manage-account': [opener: HTMLElement | null];
  logout: [];
  'view-change': [view: 'drive' | 'trash' | 'computer' | 'pubshare' | 'kasumi'];
  settings: [opener: HTMLElement];
  'kasumi-link': [opener: HTMLElement];
  'kasumi-lock': [];
  'kasumi-vaults': [];
  'computer-back': [];
  'computer-forward': [];
  'computer-up': [];
  'computer-address': [id: number | string | null];
  'edit-name': [];
  'link-google': [];
  refresh: [];
  'upload-files': [];
  'upload-folder': [];
  'pinned-folder': [folderId: number];
}>();

const drive = computed(() => props.state);
const navState = computed(() => {
  if (props.kasumiActive && props.kasumiState) return props.kasumiState;
  if (props.pubshareActive && props.pubshareState) return props.pubshareState;
  return drive.value;
});
const user = computed(() => authState.user.value);
const avatarInitial = computed(() => user.value?.name?.trim()?.charAt(0)?.toUpperCase() || 'U');
const avatarImageFailed = ref(false);
const isProfilePicUploading = ref(false);
const profilePicInput = ref<HTMLInputElement | null>(null);
const failedAccountPictures = ref<Set<string>>(new Set());
const linkedAccounts = computed(() => drive.value.linkedAccounts.value);
const collapsedLinkedAccounts = computed(() => linkedAccounts.value.slice(0, 3));

watch(
  () => user.value?.picture,
  () => {
    avatarImageFailed.value = false;
  },
);
const isTrash = computed(() => drive.value.viewMode.value === 'trash');
const canCreateFolder = computed(
  () => !props.kasumiActive && !props.computerActive && (!isTrash.value || props.pubshareActive),
);
const canToggleDetails = computed(
  () =>
    (!props.computerActive || props.computerHasTarget) &&
    (!props.kasumiActive || (props.kasumiUnlocked && props.kasumiBrowsing)),
);
const rootDragOver = ref(false);
const rootDragError = ref<string | null>(null);
const mobileSidebarOpen = ref(false);
const mobileLayout = ref(false);
const mobileNavButton = ref<HTMLButtonElement | null>(null);
const sidebarPanel = ref<HTMLElement | null>(null);
const sidebarId = useId();
useDialogFocus(
  computed(() => (mobileSidebarOpen.value && mobileLayout.value ? sidebarPanel.value : null)),
  {
    getOpener: () => mobileNavButton.value,
    onEscape: () => {
      mobileSidebarOpen.value = false;
    },
  },
);

const canDropAtDriveRoot = computed(
  () =>
    !props.locked &&
    !isTrash.value &&
    !props.computerActive &&
    !props.pubshareActive &&
    !props.kasumiActive,
);

function canDropAtSegment(segment: { id: number | string | null; current: boolean }): boolean {
  return (
    !props.publicMode &&
    canDropAtDriveRoot.value &&
    !segment.current &&
    typeof segment.id !== 'string'
  );
}

function onRootDragOver(event: DragEvent): void {
  if (
    (!props.publicMode && !canDropAtDriveRoot.value) ||
    props.locked ||
    draggedDriveEntries.value.length === 0
  )
    return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  rootDragOver.value = true;
}

function onRootDragLeave(): void {
  rootDragOver.value = false;
}

async function onRootDrop(event: DragEvent, folderId: number | null = null): Promise<void> {
  if (
    (!props.publicMode && !canDropAtDriveRoot.value) ||
    props.locked ||
    draggedDriveEntries.value.length === 0
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  rootDragOver.value = false;
  rootDragError.value = null;
  const entries = [...draggedDriveEntries.value];
  clearDraggedDriveEntries();
  try {
    await drive.value.moveEntries(entries, folderId);
    drive.value.clearSelection();
  } catch (error) {
    rootDragError.value = error instanceof Error ? error.message : 'Erro ao mover item(ns).';
  }
}
const profileOpen = ref(false);
const profileButton = ref<HTMLButtonElement | null>(null);
const createFolderButton = ref<HTMLButtonElement | null>(null);
const profilePanel = ref<HTMLElement | null>(null);
const unlockButton = ref<HTMLButtonElement | null>(null);
useDialogFocus(profilePanel, { getOpener: () => profileButton.value, onEscape: closeProfile });
const profilePanelId = useId();
const accountsExpanded = ref(false);
const linkedAccountsId = useId();
const accountsToggle = ref<HTMLButtonElement | null>(null);
const addAccount = ref<HTMLButtonElement | null>(null);
const shortcutsOpen = ref(false);
const commandPaletteOpen = ref(false);
const storageExpanded = ref(false);
const avatarContainer = ref<HTMLElement | null>(null);
const profileMenuTop = ref(0);

const quota = computed(() => drive.value.quota.value);

const storageProviders = computed<StorageTarget[]>(() => {
  if (props.publicMode) return [];
  const targets = drive.value.storageTargets.value;
  if (targets.length > 0) return targets;

  const current = quota.value;
  const providers: StorageTarget[] = [];
  if (current.gdriveMaxBytes > 0) {
    providers.push({
      key: 'google:aggregate',
      provider: 'google_drive',
      label: 'Google Drive',
      externalStorageId: null,
      usedBytes: current.gdriveUsedBytes,
      maxBytes: current.gdriveMaxBytes,
      availableBytes: Math.max(current.gdriveMaxBytes - current.gdriveUsedBytes, 0),
      nanikaUsedBytes: 0,
      status: 'ready',
    });
  }
  return providers;
});

const storageTotalUsed = computed(() =>
  props.publicMode
    ? quota.value.usedBytes
    : storageProviders.value.reduce((sum, provider) => sum + (provider.usedBytes ?? 0), 0),
);

const storageTotalMax = computed(() =>
  props.publicMode
    ? quota.value.maxBytes
    : storageProviders.value.reduce((sum, provider) => sum + (provider.maxBytes ?? 0), 0),
);

const quotaDisplayUsed = computed(() =>
  !props.publicMode && storageProviders.value.length > 0
    ? storageTotalUsed.value
    : quota.value.usedBytes + quota.value.gdriveUsedBytes,
);

const quotaDisplayMax = computed(() =>
  !props.publicMode && storageProviders.value.length > 0
    ? storageTotalMax.value
    : quota.value.maxBytes + quota.value.gdriveMaxBytes,
);

const quotaPercentLabel = computed(() => {
  const totalMax = quotaDisplayMax.value;
  const totalUsed = quotaDisplayUsed.value;
  if (totalMax === 0) return '0';
  const pct = (totalUsed / totalMax) * 100;
  if (pct > 0 && pct < 1) return pct.toFixed(1);
  return Math.round(pct).toString();
});

const quotaMaxLabel = computed(() => formatBytes(quotaDisplayMax.value, 0));

const storagePercent = computed(() => {
  const max = storageTotalMax.value;
  return max > 0 ? Math.min((storageTotalUsed.value / max) * 100, 100) : 0;
});

function providerPercent(provider: StorageTarget): number {
  if (!provider.usedBytes || !provider.maxBytes) return 0;
  return Math.min((provider.usedBytes / provider.maxBytes) * 100, 100);
}

const paletteCommands = computed<PaletteCommand[]>(() => {
  if (props.publicMode) return [];
  const commands: PaletteCommand[] = [];
  const view = props.computerActive
    ? 'computer'
    : props.kasumiActive
      ? 'kasumi'
      : props.pubshareActive
        ? 'pubshare'
        : isTrash.value
          ? 'trash'
          : 'drive';
  if (view !== 'drive') {
    commands.push({
      id: 'nav-drive',
      label: 'Ir para Meu Drive',
      icon: 'home',
      keywords: 'navegar pasta inicial',
    });
  }
  if (view !== 'computer') {
    commands.push({
      id: 'nav-computer',
      label: 'Ir para Este Computador',
      icon: 'computer',
      keywords: 'discos unidades',
    });
  }
  if (appConfig.pubshareEnabled && view !== 'pubshare') {
    commands.push({
      id: 'nav-pubshare',
      label: 'Ir para Pubshare',
      icon: 'public',
      keywords: 'publico compartilhado',
    });
  }
  if (showKasumiNav && view !== 'kasumi') {
    commands.push({
      id: 'nav-kasumi',
      label: 'Ir para Kasumi',
      icon: 'enhanced_encryption',
      keywords: 'kasumi cofre externo',
    });
  }
  if (view !== 'trash') {
    commands.push({
      id: 'nav-trash',
      label: 'Ir para a Lixeira',
      icon: 'delete',
      keywords: 'excluidos',
    });
  }
  if ((view === 'drive' && !props.locked) || view === 'pubshare') {
    commands.push(
      {
        id: 'new-folder',
        label: 'Nova pasta',
        icon: 'create_new_folder',
        hint: 'Ctrl+Shift+N',
        keywords: 'criar',
      },
      {
        id: 'upload-file',
        label: 'Upload de arquivo',
        icon: 'upload_file',
        hint: 'Ctrl+U',
        keywords: 'enviar',
      },
      {
        id: 'upload-folder',
        label: 'Importar pasta',
        icon: 'drive_folder_upload',
        hint: 'Ctrl+Shift+U',
        keywords: 'upload pasta enviar',
      },
    );
  }
  commands.push({ id: 'refresh', label: 'Atualizar', icon: 'refresh', keywords: 'recarregar' });
  if (view !== 'computer' || props.computerHasTarget) {
    commands.push({
      id: 'details',
      label: navState.value.detailsPaneOpen.value ? 'Ocultar Detalhes' : 'Mostrar Detalhes',
      icon: 'info',
      keywords: 'propriedades painel',
    });
  }
  commands.push({
    id: 'shortcuts',
    label: 'Atalhos de teclado',
    icon: 'keyboard',
    hint: '?',
    keywords: 'ajuda',
  });
  if (props.kasumiActive) {
    if (props.kasumiUnlocked) {
      commands.push({
        id: 'kasumi-lock',
        label: 'Trancar cofre Kasumi',
        icon: 'lock',
        keywords: 'bloquear segurança',
      });
    }
  } else {
    commands.push(
      props.locked
        ? { id: 'unlock', label: 'Desbloquear Drive', icon: 'lock_open', keywords: 'senha frase' }
        : { id: 'lock', label: 'Trancar Drive', icon: 'lock', keywords: 'bloquear segurança' },
    );
  }
  return commands;
});

function runPaletteCommand(id: string): void {
  switch (id) {
    case 'nav-drive':
      selectView('drive');
      break;
    case 'nav-computer':
      selectView('computer');
      break;
    case 'nav-pubshare':
      selectView('pubshare');
      break;
    case 'nav-kasumi':
      selectView('kasumi');
      break;
    case 'nav-trash':
      selectView('trash');
      break;
    case 'new-folder':
      emit('create-folder', createFolderButton.value ?? undefined);
      break;
    case 'upload-file':
      emit('upload-files');
      break;
    case 'upload-folder':
      emit('upload-folder');
      break;
    case 'refresh':
      emit('refresh');
      break;
    case 'details':
      navState.value.detailsPaneOpen.value = !navState.value.detailsPaneOpen.value;
      break;
    case 'shortcuts':
      shortcutsOpen.value = true;
      break;
    case 'lock':
      emit('lock');
      break;
    case 'unlock':
      emit('unlock', unlockButton.value ?? undefined);
      break;
    case 'kasumi-lock':
      emit('kasumi-lock');
      break;
  }
}

function closeShortcuts(): void {
  shortcutsOpen.value = false;
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || profileOpen.value) return;
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (props.publicMode) return;
    if (commandPaletteOpen.value) {
      commandPaletteOpen.value = false;
    } else if (!document.querySelector('[aria-modal="true"]')) {
      commandPaletteOpen.value = true;
    }
    return;
  }

  if (event.key === 'Escape' && shortcutsOpen.value) {
    event.preventDefault();
    shortcutsOpen.value = false;
    return;
  }
  if (event.key === 'Escape' && mobileSidebarOpen.value) {
    event.preventDefault();
    mobileSidebarOpen.value = false;
    return;
  }

  if (modifier && event.shiftKey && event.key.toLowerCase() === 'n') {
    if (
      shortcutsOpen.value ||
      document.querySelector('[aria-modal="true"]') ||
      props.publicMode ||
      props.kasumiActive ||
      (!props.pubshareActive && (props.locked || isTrash.value || props.computerActive))
    ) {
      return;
    }
    event.preventDefault();
    emit('create-folder', createFolderButton.value ?? undefined);
    return;
  }
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    if (event.key === 'Escape' && shortcutsOpen.value) shortcutsOpen.value = false;
    return;
  }
  if (
    document.querySelector(
      '[aria-modal="true"], .modal-backdrop, .dialog-backdrop, .rename-backdrop, .picker-backdrop, .palette-backdrop, .shortcuts-backdrop, .player-backdrop, .pubshare-backdrop, .unlock-backdrop',
    )
  ) {
    return;
  }
  if (shortcutsOpen.value && event.key !== 'Escape') return;

  const key = event.key.toLowerCase();
  if (event.key === 'Escape') {
    shortcutsOpen.value = false;
    return;
  }
  if ((modifier && key === 'f') || (!modifier && event.key === '/')) {
    event.preventDefault();
    document.querySelector<HTMLInputElement>('[data-explorer-search]')?.focus();
    return;
  }
  if (modifier && key === 'u') {
    if (
      props.publicMode ||
      props.kasumiActive ||
      (!props.pubshareActive && (props.locked || isTrash.value || props.computerActive))
    ) {
      return;
    }
    event.preventDefault();
    if (event.shiftKey) emit('upload-folder');
    else emit('upload-files');
    return;
  }
  if (event.altKey && event.key === 'ArrowLeft') {
    event.preventDefault();
    if (props.computerActive) emit('computer-back');
    else void navState.value.goBack();
    return;
  }
  if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault();
    if (props.computerActive) emit('computer-forward');
    else void navState.value.goForward();
    return;
  }
  if (event.altKey && event.key === 'ArrowUp') {
    event.preventDefault();
    if (props.computerActive) emit('computer-up');
    else void navState.value.navigateUp();
    return;
  }
  if (event.key === '?') {
    event.preventDefault();
    shortcutsOpen.value = true;
  }
}

function providerIcon(provider: StorageTarget): string {
  return provider.provider === 'local' ? 'hard_drive' : 'cloud';
}

function accountInitial(email: string): string {
  return email.trim().charAt(0).toUpperCase() || 'U';
}

function accountName(email: string): string {
  const local = email.split('@')[0] ?? '';
  if (!local) return 'Conta Vinculada';
  return local.charAt(0).toUpperCase() + local.slice(1);
}

function bubbleColorClass(email: string): string {
  const char = email.trim().charAt(0).toLowerCase();
  const colors = ['bubble-green', 'bubble-orange', 'bubble-blue', 'bubble-purple', 'bubble-teal'];
  return colors[(char.charCodeAt(0) || 0) % 5]!;
}

function hasProfilePicture(): boolean {
  const picture = user.value?.picture?.trim();
  return isSafeAvatarUrl(picture) && !avatarImageFailed.value;
}

function hasUsableAccountPicture(account: LinkedGoogleAccount): boolean {
  const picture = account.accountPicture?.trim();
  return isSafeAvatarUrl(picture) && !failedAccountPictures.value.has(picture);
}

function onAccountPictureError(url: string | undefined): void {
  const picture = url?.trim();
  if (!picture) return;
  failedAccountPictures.value = new Set([...failedAccountPictures.value, picture]);
}

function editProfilePic(): void {
  if (isProfilePicUploading.value) return;
  profilePicInput.value?.click();
}

async function onProfilePicSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    alert('Selecione um arquivo de imagem válido.');
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    alert('A imagem deve ter no máximo 5MB.');
    return;
  }
  isProfilePicUploading.value = true;
  try {
    const updated = await authSession.uploadProfilePic(file);
    if (updated.avatar_url) authState.updateUserProfile({ picture: updated.avatar_url });
  } catch (error) {
    alert(
      (error as { data?: { error?: string } })?.data?.error || 'Falha ao fazer upload da imagem.',
    );
  } finally {
    isProfilePicUploading.value = false;
  }
}

function providerLabel(provider: StorageTarget): string {
  return provider.provider === 'local' ? 'Nanika local' : provider.label;
}

function providerQuotaLabel(provider: StorageTarget): string {
  if (provider.usedBytes === null || provider.maxBytes === null) return 'Cota indisponível';
  return `${formatBytes(provider.usedBytes)} de ${formatBytes(provider.maxBytes)}`;
}

const shellSegments = computed(() => {
  if (props.computerActive) return props.computerPath;
  if (props.kasumiActive) {
    if (!props.kasumiUnlocked || !props.kasumiBrowsing) {
      return [{ id: null as number | null, name: 'Kasumi', current: true }];
    }
    const path = navState.value.currentPath.value;
    if (path.length === 0) {
      return [{ id: null as number | null, name: 'Kasumi', current: true }];
    }
    return [
      { id: '__kasumi_root__' as number | string | null, name: 'Kasumi', current: false },
      ...path.map((segment, index) => ({
        id: segment.id,
        name: segment.name,
        current: index === path.length - 1,
      })),
    ];
  }
  if (props.pubshareActive) {
    const path = navState.value.currentPath.value;
    if (path.length === 0) {
      return [{ id: null as number | null, name: 'Pubshare', current: true }];
    }
    return path.map((segment, index) => ({
      id: segment.id,
      name: segment.name,
      current: index === path.length - 1,
    }));
  }
  const path = drive.value.currentPath.value;
  if (path.length === 0) {
    return [
      { id: null as number | null, name: isTrash.value ? 'Lixeira' : 'Meu Drive', current: true },
    ];
  }
  return path.map((segment, index) => ({
    id: segment.id,
    name: segment.name,
    current: index === path.length - 1,
  }));
});

const hiddenAddressSegments = computed(() =>
  shellSegments.value.length > 5 ? shellSegments.value.slice(1, -2) : [],
);
const visibleAddressSegments = computed(() =>
  hiddenAddressSegments.value.length
    ? [shellSegments.value[0]!, ...shellSegments.value.slice(-2)]
    : shellSegments.value,
);

function navigateAddress(segment: {
  id: number | string | null;
  name: string;
  current: boolean;
}): void {
  if (segment.current) return;
  if (props.kasumiActive && segment.id === '__kasumi_root__') {
    emit('kasumi-vaults');
    return;
  }
  if (props.computerActive) emit('computer-address', segment.id);
  else void navState.value.navigateTo(segment.id as number | null);
}

function selectView(view: 'drive' | 'trash' | 'computer' | 'pubshare' | 'kasumi'): void {
  mobileSidebarOpen.value = false;
  emit('view-change', view);
  if (view === 'computer' || view === 'pubshare' || view === 'kasumi') return;
  if (drive.value.viewMode.value === view) return;
  void drive.value.setViewMode(view);
}

const pinnedFolders = computed(() => {
  const folders = new Map(
    drive.value.entries.value
      .filter((entry) => entry.kind === 'folder')
      .map((entry) => [entry.id, entry]),
  );
  return drive.value.pinnedFolderIds.value.map((id) => {
    const folder = folders.get(id);
    return {
      id,
      name: props.locked ? 'Pasta protegida' : folder?.decryptedName || 'Pasta indisponível',
      folderIcon: props.locked ? null : (folder?.folderIcon ?? null),
      available: !!folder,
      active: !isTrash.value && drive.value.currentFolderId.value === id,
    };
  });
});

async function navigatePinnedFolder(id: number): Promise<void> {
  if (props.locked) return;
  mobileSidebarOpen.value = false;
  if (props.computerActive || props.pubshareActive || props.kasumiActive || isTrash.value) {
    emit('view-change', 'drive');
  }
  if (isTrash.value) await drive.value.setViewMode('drive');
  await drive.value.navigateTo(id);
}

function toggleProfile(): void {
  if (!profileOpen.value) updateProfileMenuTop();
  profileOpen.value = !profileOpen.value;
}

function updateProfileMenuTop(): void {
  profileMenuTop.value = (avatarContainer.value?.getBoundingClientRect().bottom ?? 0) + 4;
}

function closeProfile(): void {
  profileOpen.value = false;
}

function onAccountsKeydown(event: KeyboardEvent): void {
  if (!accountsExpanded.value || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  if (event.target !== accountsToggle.value && event.target !== addAccount.value) return;
  event.preventDefault();
  (event.target === accountsToggle.value ? addAccount.value : accountsToggle.value)?.focus();
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!profileOpen.value) return;
  const target = event.target as Node | null;
  if (avatarContainer.value && target && avatarContainer.value.contains(target)) return;
  profileOpen.value = false;
}

function requestManageAccount(): void {
  closeProfile();
  emit('manage-account', profileButton.value);
}

function requestLogout(): void {
  closeProfile();
  emit('logout');
}

function onWindowResize(): void {
  mobileLayout.value = window.innerWidth <= 768;
  if (profileOpen.value) updateProfileMenuTop();
  if (!mobileLayout.value) {
    mobileSidebarOpen.value = false;
  }
}

onMounted(() => {
  onWindowResize();
  document.addEventListener('pointerdown', onDocumentPointerDown);
  window.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('resize', onWindowResize);
});

onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown);
  window.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('resize', onWindowResize);
});
</script>

<template>
  <div class="default-shell">
    <header class="explorer-titlebar">
      <div class="window-title">
        <img :src="brandLogoSrc" alt="" class="brand-logo" draggable="false" />
        Nanika
      </div>
    </header>

    <div v-if="rootDragError && !locked" class="drive-operation-message" role="alert">
      {{ rootDragError }}
      <button type="button" aria-label="Dispensar mensagem" @click="rootDragError = null">×</button>
    </div>

    <div class="explorer-toolbar">
      <button
        ref="mobileNavButton"
        class="toolbar-icon mobile-nav-toggle"
        type="button"
        aria-label="Menu de navegação"
        :aria-expanded="mobileSidebarOpen"
        :aria-controls="sidebarId"
        @click="mobileSidebarOpen = !mobileSidebarOpen"
      >
        <span class="material-symbols-outlined">menu</span>
      </button>
      <button
        class="toolbar-icon"
        :disabled="computerActive ? !computerCanGoBack : !navState.canGoBack.value"
        aria-label="Voltar"
        @click="computerActive ? emit('computer-back') : navState.goBack()"
      >
        <span class="material-symbols-outlined">arrow_back</span>
      </button>
      <button
        class="toolbar-icon"
        :disabled="computerActive ? !computerCanGoForward : !navState.canGoForward.value"
        aria-label="Avançar"
        @click="computerActive ? emit('computer-forward') : navState.goForward()"
      >
        <span class="material-symbols-outlined">arrow_forward</span>
      </button>
      <button
        class="toolbar-icon"
        :disabled="computerActive ? !computerCanGoUp : !navState.canGoUp.value"
        aria-label="Subir"
        @click="computerActive ? emit('computer-up') : navState.navigateUp()"
      >
        <span class="material-symbols-outlined">arrow_upward</span>
      </button>

      <nav class="address-bar" aria-label="Caminho atual">
        <span class="material-symbols-outlined">folder</span>
        <button
          v-if="!publicMode"
          class="address-segment address-root"
          @click="computerActive ? emit('computer-address', null) : navState.navigateTo(null)"
        >
          Nanika
        </button>
        <template
          v-for="(segment, index) in visibleAddressSegments"
          :key="segment.id ?? segment.name"
        >
          <details v-if="index === 1 && hiddenAddressSegments.length" class="address-overflow">
            <summary aria-label="Mostrar níveis do caminho" title="Mostrar níveis do caminho">
              …
            </summary>
            <div class="address-overflow-list">
              <button
                v-for="ancestor in hiddenAddressSegments"
                :key="ancestor.id ?? ancestor.name"
                type="button"
                @click="
                  navigateAddress(ancestor);
                  ($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open');
                "
              >
                {{ ancestor.name }}
              </button>
            </div>
          </details>
          <span v-if="!publicMode || index > 0" class="address-separator" aria-hidden="true"
            >&gt;</span
          >
          <button
            class="address-segment"
            :class="{
              current: segment.current,
              'drag-over-root': canDropAtSegment(segment) && rootDragOver,
            }"
            :disabled="segment.current"
            :aria-current="segment.current ? 'location' : undefined"
            :title="segment.name"
            @click="navigateAddress(segment)"
            @dragover="canDropAtSegment(segment) && onRootDragOver($event)"
            @dragleave="canDropAtSegment(segment) && onRootDragLeave()"
            @drop="canDropAtSegment(segment) && onRootDrop($event, segment.id as number | null)"
          >
            {{ segment.name }}
          </button>
        </template>
      </nav>

      <div class="explorer-search">
        <span class="material-symbols-outlined">search</span>
        <input
          :value="navState.searchQuery.value"
          type="search"
          data-explorer-search
          placeholder="Pesquisar"
          aria-label="Pesquisar no Drive"
          @input="navState.setSearchQuery(($event.target as HTMLInputElement).value)"
        />
        <button
          v-if="navState.searchQuery.value"
          class="explorer-search-clear"
          type="button"
          aria-label="Limpar pesquisa"
          @click="navState.setSearchQuery('')"
        >
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>

      <template v-if="publicMode">
        <button
          v-if="settingsAvailable"
          class="toolbar-icon"
          type="button"
          title="Configurações do Pubshare"
          aria-label="Configurações do Pubshare"
          @click="emit('settings', $event.currentTarget as HTMLElement)"
        >
          <span class="material-symbols-outlined">settings</span>
        </button>
        <RouterLink class="toolbar-action" to="/login">Entrar</RouterLink>
      </template>
      <template v-else-if="props.kasumiActive">
        <button
          class="toolbar-icon"
          type="button"
          :disabled="!props.kasumiUnlocked"
          :aria-label="props.kasumiUnlocked ? 'Trancar cofre Kasumi' : 'Cofre Kasumi trancado'"
          :title="props.kasumiUnlocked ? 'Trancar cofre Kasumi' : 'Cofre Kasumi trancado'"
          @click="props.kasumiUnlocked && emit('kasumi-lock')"
        >
          <span class="material-symbols-outlined">lock</span>
        </button>
      </template>
      <template v-else-if="props.locked">
        <button
          ref="unlockButton"
          class="toolbar-action"
          aria-label="Desbloquear"
          @click="emit('unlock', $event.currentTarget as HTMLElement)"
        >
          <span class="material-symbols-outlined">lock_open</span>
          Desbloquear
        </button>
      </template>
      <template v-else>
        <button
          class="toolbar-icon"
          aria-label="Trancar Drive"
          title="Trancar Drive"
          @click="emit('lock')"
        >
          <span class="material-symbols-outlined">lock</span>
        </button>
      </template>

      <div v-if="!publicMode" ref="avatarContainer" class="avatar-container">
        <button
          ref="profileButton"
          class="avatar-btn"
          type="button"
          aria-label="Menu da conta"
          aria-haspopup="dialog"
          :aria-expanded="profileOpen"
          :aria-controls="profileOpen ? profilePanelId : undefined"
          @click.stop="toggleProfile"
        >
          <img
            v-if="hasProfilePicture()"
            class="avatar-img"
            :src="user?.picture"
            alt=""
            referrerpolicy="no-referrer"
            @error="avatarImageFailed = true"
          />
          <span v-else class="avatar-fallback">{{ avatarInitial }}</span>
        </button>

        <input
          ref="profilePicInput"
          class="profile-pic-input"
          type="file"
          accept="image/*"
          @change="onProfilePicSelected"
        />

        <div
          v-if="profileOpen"
          :id="profilePanelId"
          ref="profilePanel"
          class="profile-dropdown"
          role="dialog"
          aria-label="Conta"
          tabindex="-1"
          :style="{ '--profile-menu-top': `${profileMenuTop}px` }"
          @click.stop
        >
          <button
            class="profile-close-btn"
            type="button"
            aria-label="Fechar menu da conta"
            title="Fechar"
            @click="closeProfile"
          >
            <span class="material-symbols-outlined">close</span>
          </button>

          <div class="profile-email-header">{{ user?.email || 'user@example.com' }}</div>

          <div class="profile-main-section">
            <div class="profile-pic-ring">
              <div
                class="profile-pic-wrapper"
                :class="{ uploading: isProfilePicUploading }"
                title="Mudar foto de perfil"
                @click="editProfilePic"
              >
                <img
                  v-if="hasProfilePicture()"
                  class="profile-pic-large"
                  :src="user?.picture"
                  alt="Avatar"
                  referrerpolicy="no-referrer"
                  @error="avatarImageFailed = true"
                />
                <div v-else class="profile-pic-fallback-large">{{ avatarInitial }}</div>
                <span
                  v-if="isProfilePicUploading"
                  class="profile-pic-loading"
                  role="status"
                  aria-label="Atualizando foto de perfil"
                >
                  <span class="profile-spinner"></span>
                </span>
                <button
                  v-else
                  class="profile-pic-camera-badge"
                  type="button"
                  aria-label="Alterar foto de perfil"
                >
                  <span class="material-symbols-outlined">photo_camera</span>
                </button>
              </div>
            </div>

            <div class="profile-greeting">
              <div class="profile-greeting-row">
                <span>Olá, {{ user?.name || 'usuário' }}!</span>
                <button
                  class="edit-name-btn"
                  type="button"
                  title="Editar nome"
                  aria-label="Editar nome"
                  @click="emit('edit-name')"
                >
                  <span class="material-symbols-outlined" style="font-size: 16px">edit</span>
                </button>
              </div>
            </div>

            <button class="profile-manage-account-btn" type="button" @click="requestManageAccount">
              Gerenciar sua Conta Nanika
            </button>
          </div>

          <div class="profile-cards-section" @keydown="onAccountsKeydown">
            <button
              ref="accountsToggle"
              type="button"
              class="profile-card-row profile-accounts-toggle"
              :aria-expanded="accountsExpanded"
              :aria-controls="linkedAccountsId"
              @click="accountsExpanded = !accountsExpanded"
            >
              <span class="card-row-text">{{
                accountsExpanded ? 'Ocultar contas vinculadas' : 'Mostrar contas vinculadas'
              }}</span>
              <span v-if="!accountsExpanded" class="card-row-bubbles" aria-hidden="true">
                <template v-for="account in collapsedLinkedAccounts" :key="account.id">
                  <img
                    v-if="hasUsableAccountPicture(account)"
                    class="user-bubble-img bubble-small"
                    :src="account.accountPicture"
                    :alt="'Foto de ' + account.accountEmail"
                    referrerpolicy="no-referrer"
                    decoding="async"
                    loading="lazy"
                    @error="onAccountPictureError(account.accountPicture)"
                  />
                  <span v-else class="user-bubble" :class="bubbleColorClass(account.accountEmail)">
                    {{ accountInitial(account.accountEmail) }}
                  </span>
                </template>
                <span v-if="linkedAccounts.length > 3" class="user-bubble bubble-blue">
                  +{{ linkedAccounts.length - 3 }}
                </span>
              </span>
              <span class="material-symbols-outlined bubble-chevron" aria-hidden="true">{{
                accountsExpanded ? 'expand_less' : 'expand_more'
              }}</span>
            </button>
            <div
              v-show="accountsExpanded"
              :id="linkedAccountsId"
              class="profile-card-expanded-container"
            >
              <div
                v-for="account in linkedAccounts"
                :key="account.id"
                class="profile-card-subrow"
                @click.stop
              >
                <img
                  v-if="hasUsableAccountPicture(account)"
                  class="user-bubble-img"
                  :src="account.accountPicture"
                  :alt="'Foto de ' + account.accountEmail"
                  referrerpolicy="no-referrer"
                  decoding="async"
                  loading="lazy"
                  @error="onAccountPictureError(account.accountPicture)"
                />
                <span v-else class="user-bubble" :class="bubbleColorClass(account.accountEmail)">
                  {{ accountInitial(account.accountEmail) }}
                </span>
                <div class="subrow-details">
                  <span class="subrow-name">{{ accountName(account.accountEmail) }}</span>
                  <span class="subrow-email">{{ account.accountEmail }}</span>
                </div>
              </div>
              <button
                ref="addAccount"
                class="profile-card-subrow action-row"
                type="button"
                @click.stop="emit('link-google')"
              >
                <span class="user-bubble bubble-add">
                  <span class="material-symbols-outlined">add</span>
                </span>
                <span class="action-row-text">Adicionar outra conta</span>
              </button>
            </div>

            <div class="profile-card-row no-hover quota-row">
              <div class="quota-card-content">
                <span class="material-symbols-outlined quota-card-icon">cloud</span>
                <span class="quota-card-text">
                  Você usou {{ quotaPercentLabel }}% de {{ quotaMaxLabel }} ({{
                    formatBytes(quotaDisplayUsed)
                  }})
                </span>
              </div>
            </div>
          </div>

          <button class="profile-logout-btn" type="button" @click="requestLogout">
            <span class="material-symbols-outlined">logout</span>
            Sair da conta
          </button>

          <div class="profile-dropdown-footer">Política de Privacidade • Termos de Serviço</div>
        </div>
      </div>
    </div>

    <div class="explorer-commandbar" role="toolbar" aria-label="Ações do Explorer">
      <button
        v-if="!kasumiActive"
        class="command-btn primary"
        type="button"
        title="Nova pasta (Ctrl+Shift+N)"
        aria-label="Nova pasta"
        :disabled="!canCreateFolder"
        ref="createFolderButton"
        data-create-folder
        @click="canCreateFolder && emit('create-folder', $event.currentTarget as HTMLElement)"
      >
        <span class="material-symbols-outlined">create_new_folder</span>
        Nova pasta
      </button>
      <button
        v-if="!kasumiActive && ((!isTrash && !computerActive && !locked) || pubshareActive)"
        class="mobile-only-cmd"
        type="button"
        title="Upload de arquivo"
        @click="emit('upload-files')"
      >
        <span class="material-symbols-outlined">upload_file</span>
        Upload
      </button>
      <button
        v-if="!kasumiActive && ((!isTrash && !computerActive && !locked) || pubshareActive)"
        class="mobile-only-cmd"
        type="button"
        title="Importar pasta"
        @click="emit('upload-folder')"
      >
        <span class="material-symbols-outlined">drive_folder_upload</span>
        Pasta
      </button>
      <button
        v-if="kasumiActive"
        class="command-btn primary"
        type="button"
        title="Vincular cofre Kasumi"
        @click="emit('kasumi-link', $event.currentTarget as HTMLElement)"
      >
        <span class="material-symbols-outlined">add_link</span>
        Vincular cofre
      </button>
      <button
        v-if="pubshareActive && settingsAvailable"
        class="command-btn"
        type="button"
        title="Configurações do Pubshare"
        @click="emit('settings', $event.currentTarget as HTMLElement)"
      >
        <span class="material-symbols-outlined">settings</span>
        Configurações
      </button>
      <slot name="commandbar-actions" />
      <span class="command-spacer"></span>
      <button
        class="command-btn details-toggle-btn"
        type="button"
        :class="{ active: canToggleDetails && navState.detailsPaneOpen.value }"
        :disabled="!canToggleDetails"
        title="Mostrar detalhes e propriedades"
        aria-label="Detalhes"
        :aria-expanded="canToggleDetails && navState.detailsPaneOpen.value"
        @click="canToggleDetails && navState.toggleDetailsPane()"
      >
        <span class="material-symbols-outlined">info</span>
        Detalhes
      </button>
    </div>

    <div class="explorer-body">
      <div
        v-if="mobileSidebarOpen"
        class="mobile-sidebar-backdrop"
        aria-hidden="true"
        @click="mobileSidebarOpen = false"
      ></div>
      <aside
        :id="sidebarId"
        ref="sidebarPanel"
        class="explorer-sidebar"
        :role="mobileSidebarOpen ? 'dialog' : undefined"
        :aria-modal="mobileSidebarOpen ? true : undefined"
        tabindex="-1"
        :class="{ 'mobile-open': mobileSidebarOpen }"
        aria-label="Navegação do Explorer"
        :inert="(mobileLayout && !mobileSidebarOpen) || undefined"
        :aria-hidden="mobileLayout && !mobileSidebarOpen ? true : undefined"
      >
        <div class="mobile-sidebar-header">
          <span class="mobile-sidebar-title">
            <img :src="brandLogoSrc" alt="" class="brand-logo" draggable="false" />
            Nanika
          </span>
          <button
            class="mobile-sidebar-close"
            type="button"
            aria-label="Fechar navegação"
            data-initial-focus
            @click="mobileSidebarOpen = false"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>
        <template v-if="publicMode">
          <div class="sidebar-heading">Nanika</div>
          <RouterLink
            class="explorer-nav active"
            :class="{ 'drag-over-root': rootDragOver }"
            to="/pubshare"
            @click="mobileSidebarOpen = false"
            @dragover="onRootDragOver"
            @dragleave="onRootDragLeave"
            @drop="onRootDrop($event)"
          >
            <span class="material-symbols-outlined">public</span>
            Pubshare
          </RouterLink>
        </template>
        <template v-else>
          <button
            class="explorer-nav"
            :class="{
              active: !isTrash && !computerActive && !pubshareActive && !kasumiActive,
              'drag-over-root': rootDragOver,
            }"
            @click="selectView('drive')"
            @dragover="onRootDragOver"
            @dragleave="onRootDragLeave"
            @drop="onRootDrop($event)"
          >
            <span class="material-symbols-outlined">home</span>
            Meu Drive
          </button>
          <button
            class="explorer-nav"
            :class="{ active: computerActive }"
            type="button"
            @click="selectView('computer')"
          >
            <span class="material-symbols-outlined">computer</span>
            Este Computador
          </button>

          <section
            v-if="
              drive.pinnedFoldersLoading.value ||
              pinnedFolders.length > 0 ||
              drive.pinnedFoldersError.value
            "
            class="pinned-section"
            aria-labelledby="pinned-title"
          >
            <div v-if="drive.pinnedFoldersLoading.value" class="pinned-loading" role="status">
              Carregando...
            </div>
            <button
              v-for="folder in pinnedFolders"
              :key="folder.id"
              class="pinned-item"
              :class="{ active: folder.active }"
              :disabled="locked || !folder.available"
              :aria-current="folder.active ? 'page' : undefined"
              :aria-label="folder.available ? folder.name : folder.name + ', indisponível'"
              @click="navigatePinnedFolder(folder.id)"
            >
              <FileTypeIcon
                class="pinned-folder-icon"
                :file-type="locked ? 'unknown' : 'folder'"
                :folder-icon="folder.folderIcon"
                size="sm"
              />
              <span class="pinned-name">{{ folder.name }}</span>
              <span class="material-symbols-outlined pinned-pin-icon" aria-hidden="true">
                push_pin
              </span>
            </button>
            <p v-if="drive.pinnedFoldersError.value" class="pinned-error" role="status">
              {{ drive.pinnedFoldersError.value }}
            </p>
          </section>

          <div class="sidebar-heading">Nanika</div>
          <button
            v-if="appConfig.pubshareEnabled"
            class="explorer-nav"
            type="button"
            :class="{ active: pubshareActive }"
            @click="selectView('pubshare')"
          >
            <span class="material-symbols-outlined">public</span>
            Pubshare
          </button>
          <button
            v-if="showKasumiNav"
            class="explorer-nav"
            type="button"
            :class="{ active: kasumiActive }"
            @click="selectView('kasumi')"
          >
            <span class="material-symbols-outlined" aria-hidden="true">sync</span>
            Kasumi
          </button>
          <button
            class="explorer-nav"
            :class="{
              active: isTrash && !computerActive && !pubshareActive && !kasumiActive,
            }"
            @click="selectView('trash')"
          >
            <span class="material-symbols-outlined">delete</span>
            Lixeira
          </button>
        </template>

        <div class="storage-summary">
          <button
            class="storage-summary-toggle"
            type="button"
            :aria-expanded="storageExpanded"
            @click="storageExpanded = !storageExpanded"
          >
            <span class="material-symbols-outlined">
              {{ storageExpanded ? 'expand_more' : 'chevron_right' }}
            </span>
            <span>Armazenamento</span>
          </button>
          <div class="storage-track"><span :style="{ width: `${storagePercent}%` }"></span></div>
          <small>{{ formatBytes(storageTotalUsed) }} de {{ formatBytes(storageTotalMax) }}</small>

          <div v-if="storageExpanded" class="storage-providers">
            <div v-for="provider in storageProviders" :key="provider.key" class="storage-provider">
              <div class="storage-provider-heading">
                <span class="material-symbols-outlined">{{ providerIcon(provider) }}</span>
                <span class="storage-provider-name" :title="provider.label">{{
                  providerLabel(provider)
                }}</span>
              </div>
              <div class="storage-track" :class="{ gdrive: provider.provider === 'google_drive' }">
                <span :style="{ width: `${providerPercent(provider)}%` }"></span>
              </div>
              <small>{{ providerQuotaLabel(provider) }}</small>
            </div>
          </div>
        </div>
      </aside>

      <main
        class="explorer-content"
        :inert="mobileSidebarOpen || undefined"
        @mousedown="onWorkspaceMouseDown"
      >
        <slot />
        <div
          v-if="drawingRectangle"
          class="selection-box"
          :style="dragRectangleStyle"
          aria-hidden="true"
        ></div>
      </main>
    </div>

    <div v-if="shortcutsOpen" class="shortcuts-backdrop" @click.self="closeShortcuts">
      <section
        class="shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        @click.stop
      >
        <header>
          <h2 id="shortcuts-title">Atalhos de teclado</h2>
          <button
            class="shortcut-close"
            type="button"
            aria-label="Fechar atalhos"
            @click="closeShortcuts"
          >
            <span class="material-symbols-outlined">close</span>
          </button>
        </header>
        <dl>
          <div>
            <dt>Ctrl + K</dt>
            <dd>Command palette</dd>
          </div>
          <div>
            <dt>Ctrl + F ou /</dt>
            <dd>Pesquisar</dd>
          </div>
          <div>
            <dt>Ctrl + Shift + N</dt>
            <dd>Nova pasta</dd>
          </div>
          <div>
            <dt>Ctrl + U</dt>
            <dd>Upload de arquivo</dd>
          </div>
          <div>
            <dt>Ctrl + Shift + U</dt>
            <dd>Upload de pasta</dd>
          </div>
          <div>
            <dt>Alt + ← / → / ↑</dt>
            <dd>Voltar / avançar / subir</dd>
          </div>
          <div>
            <dt>Ctrl + A</dt>
            <dd>Selecionar tudo</dd>
          </div>
          <div>
            <dt>F2</dt>
            <dd>Renomear item selecionado</dd>
          </div>
          <div>
            <dt>Enter</dt>
            <dd>Abrir pasta / visualizar arquivo</dd>
          </div>
          <div>
            <dt>Espaço</dt>
            <dd>Selecionar ou desmarcar o item em foco</dd>
          </div>
          <div>
            <dt>Shift + F10</dt>
            <dd>Abrir o menu de contexto do item em foco</dd>
          </div>
          <div>
            <dt>Delete</dt>
            <dd>{{ publicMode ? 'Excluir permanentemente' : 'Mover para a lixeira' }}</dd>
          </div>
          <div>
            <dt>Esc</dt>
            <dd>Limpar seleção / fechar painéis</dd>
          </div>
          <div>
            <dt>?</dt>
            <dd>Mostrar esta ajuda</dd>
          </div>
        </dl>
      </section>
    </div>

    <CommandPalette
      v-model:open="commandPaletteOpen"
      :commands="paletteCommands"
      @selected="runPaletteCommand"
    />
  </div>
</template>

<style scoped>
.default-shell {
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--default-window-bg);
  color: var(--default-text);
  font-family: 'Segoe UI', sans-serif;
  overflow: hidden;
}

.explorer-titlebar {
  height: 40px;
  flex: 0 0 40px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px 0 16px;
  background: var(--default-titlebar-bg);
  border-bottom: 1px solid var(--default-border);
}

.window-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.brand-logo {
  width: 18px;
  height: 18px;
  border-radius: 0;
  object-fit: contain;
  flex: none;
}

.window-title .material-symbols-outlined {
  color: var(--default-accent);
  font-size: 18px;
}

.explorer-toolbar {
  min-height: 44px;
  height: 44px;
  flex: 0 0 44px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--default-toolbar-bg);
  border-bottom: 1px solid var(--default-border);
}

.toolbar-icon,
.toolbar-action {
  border: 1px solid transparent;
  background: transparent;
  border-radius: 0;
  color: var(--default-muted);
  min-height: 30px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  cursor: pointer;
}

.toolbar-icon:not(:disabled):hover,
.toolbar-action:hover {
  background: var(--default-hover);
  border-color: var(--default-border);
  color: var(--default-text);
}

.toolbar-icon:disabled {
  opacity: 0.45;
  cursor: default;
}

.toolbar-action {
  color: var(--default-text);
  font-size: 12px;
}

.toolbar-icon .material-symbols-outlined,
.toolbar-action .material-symbols-outlined {
  font-size: 18px;
}

.explorer-search {
  display: flex;
  align-items: center;
  gap: 6px;
  width: min(280px, 30vw);
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--default-border-strong);
  background: var(--default-surface);
  color: var(--default-muted);
}

.explorer-search .material-symbols-outlined {
  font-size: 16px;
}

.explorer-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--default-text);
  font: inherit;
}

.explorer-search-clear {
  display: inline-flex;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 1px;
}

.explorer-search-clear .material-symbols-outlined {
  font-size: 15px;
}

.explorer-commandbar {
  height: 38px;
  flex: 0 0 38px;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 12px;
  background: var(--default-workspace-surface-alt);
  border-bottom: 1px solid var(--default-border);
}

.command-btn,
.explorer-commandbar :deep(.command-btn) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.command-btn:hover:not(:disabled),
.explorer-commandbar :deep(.command-btn:hover:not(:disabled)) {
  background: var(--default-hover);
  border-color: var(--default-border);
}

.command-btn.primary {
  color: var(--default-accent);
}

.command-btn:disabled {
  color: var(--default-muted);
  opacity: 0.42;
  cursor: default;
}

.command-btn.active {
  background: var(--default-item-selected-bg);
  border-color: var(--default-item-selected-border);
}

.command-btn .material-symbols-outlined,
.explorer-commandbar :deep(.command-btn .material-symbols-outlined) {
  font-size: 17px;
}

.command-spacer {
  flex: 1;
}

.address-bar {
  flex: 1;
  min-width: 120px;
  height: 30px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  background: var(--default-surface);
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  color: var(--default-muted);
  font-size: 12px;
  overflow: hidden;
}

.address-bar .material-symbols-outlined {
  font-size: 16px;
  color: var(--default-accent);
}

.address-segment,
.address-root {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--default-muted);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}

.address-segment:not(:disabled):hover {
  color: var(--default-accent);
  text-decoration: underline;
}

.address-segment.current {
  color: var(--default-text);
  cursor: default;
}

.address-separator {
  color: var(--default-muted);
}

.explorer-body {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.explorer-sidebar {
  width: 220px;
  flex: 0 0 220px;
  min-height: 0;
  box-sizing: border-box;
  padding: 12px 8px;
  background: var(--default-sidebar-bg);
  border-right: 1px solid var(--default-border);
  overflow: hidden;
}

.sidebar-heading {
  padding: 8px 12px 5px;
  color: var(--default-muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.explorer-nav {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  border: 0;
  border-radius: 0;
  padding: 8px 12px;
  background: transparent;
  color: var(--default-text);
  text-align: left;
  font-size: 13px;
  cursor: pointer;
}

.explorer-nav:hover {
  background: var(--default-hover);
}

.explorer-nav.active {
  background: var(--default-item-selected-bg);
  color: var(--default-text);
  font-weight: 600;
}

.address-segment.drag-over-root,
.explorer-nav.drag-over-root {
  outline: 2px solid var(--default-accent, #1a73e8);
  outline-offset: -2px;
}

.explorer-nav .material-symbols-outlined {
  font-size: 18px;
}

.pinned-section {
  margin: 4px 0 10px;
}

.pinned-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 36px;
  padding: 7px 16px 7px 12px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-text);
  text-align: left;
  cursor: pointer;
  font: inherit;
}

.pinned-item:hover:not(:disabled),
.pinned-item.active {
  background: var(--default-hover);
}

.pinned-item.active {
  color: var(--default-accent);
}

.pinned-item:disabled {
  cursor: default;
  opacity: 0.7;
}

.pinned-item .material-symbols-outlined {
  font-size: 18px;
}

.pinned-folder-icon {
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
  object-fit: contain;
}

.pinned-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pinned-pin-icon {
  margin-left: auto;
  font-size: 16px !important;
  color: var(--default-muted);
}

.pinned-loading,
.pinned-error {
  padding: 4px 16px;
  color: var(--default-muted);
  font-size: 11px;
}

.pinned-error {
  color: #b3261e;
}

.storage-summary {
  margin: 24px 12px 0;
  color: var(--default-muted);
  font-size: 11px;
}

.storage-summary-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.storage-summary-toggle:hover {
  color: var(--default-text);
}

.storage-summary-toggle .material-symbols-outlined {
  font-size: 16px;
}

.storage-track {
  height: 4px;
  margin: 7px 0 4px;
  background: var(--storage-track-bg);
  border-radius: 0;
  overflow: hidden;
}

.storage-track span {
  display: block;
  height: 100%;
  background: var(--storage-fill-bg);
}

.storage-track.gdrive {
  background: var(--storage-gdrive-track-bg);
}

.storage-track.gdrive span {
  background: var(--storage-gdrive-fill-bg);
}

.storage-providers {
  display: grid;
  gap: 10px;
  margin-top: 10px;
  max-height: 220px;
  overflow-y: auto;
}

.storage-provider {
  min-width: 0;
}

.storage-provider-heading {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 4px;
}

.storage-provider-heading .material-symbols-outlined {
  font-size: 14px;
}

.storage-provider-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.explorer-content {
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
  background: var(--default-content-bg);
}

.avatar-container {
  position: relative;
}

.avatar-btn {
  border: 0;
  border-radius: 0;
  padding: 2px;
  background: transparent;
  cursor: pointer;
  transition:
    background 120ms ease,
    outline-color 120ms ease;
}

.avatar-btn:hover,
.avatar-btn:focus-visible {
  background: var(--default-workspace-hover);
  outline: 1px solid var(--default-border-strong);
}

.avatar-img {
  width: 32px;
  height: 32px;
  border-radius: 0;
  object-fit: cover;
}

.avatar-fallback {
  width: 32px;
  height: 32px;
  border-radius: 0;
  background: var(--default-item-selected-bg);
  color: var(--default-workspace-text);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 500;
  font-size: 16px;
}

.address-bar:has(.address-overflow[open]) {
  overflow: visible;
}

.address-overflow {
  flex: none;
}
.address-overflow summary {
  list-style: none;
  cursor: pointer;
  padding-inline: 6px;
}
.address-overflow-list {
  position: absolute;
  z-index: 1100;
  display: grid;
  max-width: min(280px, 90vw);
  max-height: min(60dvh, 300px);
  overflow: auto;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
}
.address-overflow-list button {
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  padding: 6px 10px;
  cursor: pointer;
}

.profile-dropdown {
  position: absolute;
  right: 0;
  top: 100%;
  margin-top: 4px;
  width: 320px;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - var(--profile-menu-top, 64px) - 8px);
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  padding: 12px;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  border-radius: 0;
  box-shadow: var(--default-context-shadow);
  color: var(--default-workspace-text);
  font-family: 'Segoe UI', 'Roboto', sans-serif;
  z-index: 1000;
  box-sizing: border-box;
}

.profile-close-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.profile-close-btn:hover {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.profile-close-btn .material-symbols-outlined {
  font-size: 20px;
}

.profile-email-header {
  color: var(--default-workspace-muted);
  font-family: 'Roboto', sans-serif;
  font-size: 12px;
  font-weight: 400;
  text-align: left;
  margin: 0 0 10px;
  padding: 0 30px 10px 0;
  border-bottom: 1px solid var(--default-workspace-border);
}

.profile-main-section {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
}

.profile-pic-ring {
  display: inline-block;
}

.profile-pic-wrapper {
  position: relative;
  width: 56px;
  height: 56px;
  border-radius: 0;
  background: var(--default-workspace-surface-alt);
  border: 1px solid var(--default-border-strong);
  padding: 0;
  box-sizing: border-box;
  cursor: pointer;
}

.profile-pic-large {
  width: 100%;
  height: 100%;
  border-radius: 0;
  object-fit: cover;
}

.profile-pic-fallback-large {
  width: 100%;
  height: 100%;
  border-radius: 0;
  background: var(--default-item-selected-bg);
  color: var(--default-workspace-text);
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: 'Roboto', sans-serif;
  font-size: 22px;
  font-weight: 500;
}

.profile-pic-camera-badge {
  position: absolute;
  bottom: -1px;
  right: -1px;
  width: 22px;
  height: 22px;
  border-radius: 0;
  background: var(--default-context-bg);
  border: 1px solid var(--default-context-border);
  box-shadow: none;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  color: var(--default-workspace-text);
}

.profile-pic-camera-badge:hover {
  background: var(--default-context-hover);
}

.profile-pic-camera-badge .material-symbols-outlined {
  font-size: 13px;
}

.profile-greeting {
  color: var(--default-workspace-text);
  font-family: 'Roboto', sans-serif;
  font-size: 15px;
  font-weight: 400;
  margin-top: 12px;
  text-align: left;
  width: 100%;
}

.profile-greeting-row > span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.profile-greeting-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
}

.edit-name-btn {
  flex: none;
  background: none;
  border: 0;
  color: var(--default-workspace-muted);
  font-family: 'Roboto', sans-serif;
  cursor: pointer;
  padding: 4px;
  border-radius: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.edit-name-btn:hover {
  background: var(--default-context-hover);
  color: var(--default-workspace-text);
}

.profile-manage-account-btn {
  width: 100%;
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font-family: 'Roboto', sans-serif;
  font-size: 13px;
  font-weight: 400;
  text-align: left;
  cursor: pointer;
}

.profile-manage-account-btn:hover {
  background: var(--default-context-hover);
  border-color: var(--default-border-strong);
}

.profile-cards-section {
  width: 100%;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--default-workspace-border);
  display: flex;
  flex-direction: column;
  gap: 0;
}

.profile-card-expanded-container {
  background: transparent;
  border-radius: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.profile-card-row {
  background: transparent;
  border-radius: 0;
  padding: 8px 10px;
  border-bottom: 1px solid var(--default-workspace-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  box-sizing: border-box;
  cursor: pointer;
  width: 100%;
}

.profile-accounts-toggle,
button.action-row {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}

.profile-card-row:last-child {
  border-bottom: 0;
}

.profile-card-row:hover:not(.no-hover) {
  background: var(--default-context-hover);
}

.profile-card-row.no-hover {
  cursor: default;
}

.quota-row {
  margin-top: 5px;
}

.card-row-text {
  color: var(--default-workspace-text);
  font-family: 'Roboto', sans-serif;
  font-size: 13px;
  font-weight: 400;
}

.card-row-bubbles {
  display: flex;
  align-items: center;
  gap: 4px;
}

.bubble-chevron {
  font-size: 18px;
  color: var(--default-workspace-muted);
  margin-left: 2px;
}

.profile-pic-input {
  display: none;
}

.profile-pic-loading {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.48);
  border-radius: inherit;
}

.profile-spinner {
  width: 24px;
  height: 24px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  border-radius: 50%;
  animation: profile-spin 0.8s linear infinite;
}

@keyframes profile-spin {
  to {
    transform: rotate(360deg);
  }
}

.user-bubble {
  width: 32px;
  height: 32px;
  border-radius: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-weight: 500;
  flex-shrink: 0;
}

.user-bubble-img {
  width: 32px;
  height: 32px;
  border-radius: 0;
  object-fit: cover;
  flex-shrink: 0;
}

.user-bubble-img.bubble-small {
  width: 28px;
  height: 28px;
}

.bubble-green {
  background: #137333;
}

.bubble-orange {
  background: #c93300;
}

.bubble-purple {
  background: #8e24aa;
}

.bubble-teal {
  background: #00897b;
}

.user-bubble.bubble-blue {
  background: var(--default-item-selected-bg);
  color: var(--default-workspace-text);
  border: 1px solid var(--default-item-selected-border);
  font-weight: 600;
  margin-left: 2px;
}

.bubble-add {
  background: var(--default-item-selected-bg);
  color: var(--default-workspace-text);
}

.bubble-add .material-symbols-outlined {
  font-size: 18px;
}

.subrow-details {
  display: flex;
  flex-direction: column;
  font-family: 'Roboto', sans-serif;
  min-width: 0;
  text-align: left;
}

.subrow-name {
  color: var(--default-workspace-text);
  font-size: 13px;
  font-weight: 400;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.subrow-email {
  color: var(--default-workspace-muted);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.action-row-text {
  color: var(--default-workspace-text);
  font-size: 13px;
  font-weight: 400;
}

.quota-card-content {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  margin-top: 0;
}

.quota-card-icon {
  color: var(--default-workspace-text);
  font-size: 16px;
}

.quota-card-text {
  color: var(--default-workspace-muted);
  font-family: 'Roboto', sans-serif;
  font-size: 12px;
}

.profile-card-subrow {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  background: transparent;
  border-bottom: 1px solid var(--default-workspace-border);
  cursor: pointer;
  box-sizing: border-box;
}

.profile-card-subrow:hover {
  background: var(--default-context-hover);
}

.user-bubble {
  width: 32px;
  height: 32px;
  border-radius: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 500;
  font-size: 14px;
  flex-shrink: 0;
}

.bubble-add {
  background: var(--default-item-selected-bg);
  color: var(--default-workspace-text);
}

.bubble-add .material-symbols-outlined {
  font-size: 18px;
}

.action-row-text {
  color: var(--default-workspace-text);
  font-family: 'Roboto', sans-serif;
  font-size: 13px;
  font-weight: 400;
}

.profile-logout-btn {
  width: 100%;
  margin: 10px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--default-workspace-border);
  border-radius: 0;
  background: transparent;
  color: var(--default-workspace-text);
  font-family: 'Roboto', sans-serif;
  font-size: 13px;
  font-weight: 400;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  cursor: pointer;
}

.profile-logout-btn:hover {
  background: #3a2323;
  border-color: #7f1d1d;
  color: #ff8a80;
}

.profile-logout-btn .material-symbols-outlined {
  font-size: 16px;
}

.profile-dropdown-footer {
  color: #8a8a8a;
  font-family: 'Roboto', sans-serif;
  font-size: 10px;
  text-align: left;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--default-workspace-border);
}

.mobile-nav-toggle,
.mobile-only-cmd,
.mobile-sidebar-backdrop,
.mobile-sidebar-header {
  display: none;
}

@media (max-width: 768px) {
  .default-shell {
    height: 100dvh;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }

  .default-shell input,
  .default-shell textarea {
    -webkit-user-select: text;
    user-select: text;
  }

  .explorer-titlebar {
    display: none;
  }

  .mobile-nav-toggle,
  .mobile-only-cmd {
    display: inline-flex;
  }

  .explorer-toolbar {
    height: auto;
    min-height: 44px;
    flex: 0 0 auto;
    flex-wrap: wrap;
    padding: 6px 8px;
    gap: 4px;
  }

  .toolbar-icon {
    min-width: 32px;
    min-height: 34px;
    padding: 0 5px;
    justify-content: center;
    flex-shrink: 0;
  }

  .toolbar-action {
    min-height: 34px;
    padding: 0 7px;
    gap: 4px;
    font-size: 12px;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .avatar-container {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
  }

  .address-bar {
    flex: 1 1 0%;
    min-width: 0;
    height: 34px;
    padding: 0 8px;
    gap: 5px;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .address-bar > :not(.current, .address-overflow) {
    display: none;
  }

  .address-bar .address-segment.current {
    flex: 1;
    overflow: hidden;
    text-align: left;
    text-overflow: ellipsis;
  }

  .address-bar::-webkit-scrollbar {
    display: none;
  }

  .explorer-toolbar button[aria-label='Voltar'],
  .explorer-toolbar button[aria-label='Avançar'] {
    display: none;
  }

  .explorer-search {
    order: 10;
    flex: 1 1 100%;
    width: 100%;
    height: 34px;
  }

  .explorer-commandbar {
    height: auto;
    min-height: 40px;
    flex: 0 0 auto;
    flex-wrap: wrap;
    padding: 4px 8px;
    gap: 4px;
    overflow-x: visible;
  }

  .command-spacer {
    display: none;
  }

  .command-btn,
  .explorer-commandbar :deep(.command-btn),
  .mobile-only-cmd {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 30px;
    padding: 0 7px;
    border: 1px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--default-text);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .mobile-only-cmd:hover {
    background: var(--default-hover);
    border-color: var(--default-border);
  }

  .mobile-only-cmd .material-symbols-outlined {
    font-size: 17px;
  }

  .details-toggle-btn {
    display: none !important;
  }

  .explorer-commandbar:not(:has(button:not(.details-toggle-btn))) {
    display: none;
  }

  .mobile-sidebar-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 1190;
    background: rgba(0, 0, 0, 0.55);
  }

  .explorer-sidebar {
    display: flex;
    flex-direction: column;
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: min(280px, 82vw);
    flex: none;
    z-index: 1200;
    padding: 12px 10px 20px;
    overflow-y: auto;
    transform: translateX(-100%);
    visibility: hidden;
    transition: transform 180ms ease;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  }

  .explorer-sidebar.mobile-open {
    transform: translateX(0);
    visibility: visible;
  }

  .mobile-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px 12px;
    margin-bottom: 6px;
    border-bottom: 1px solid var(--default-border);
  }

  .mobile-sidebar-title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
    color: var(--default-text);
  }

  .mobile-sidebar-title .material-symbols-outlined {
    font-size: 18px;
    color: var(--default-accent);
  }

  .mobile-sidebar-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 0;
    background: transparent;
    color: var(--default-muted);
    cursor: pointer;
  }

  .explorer-nav {
    min-height: 40px;
  }

  .profile-dropdown {
    position: fixed;
    top: 52px;
    right: 8px;
    left: 8px;
    width: auto;
    max-width: calc(100vw - 16px);
    max-height: calc(100dvh - 64px);
    overflow-y: auto;
  }
}
.shortcuts-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.45);
}

.shortcuts-dialog {
  width: min(520px, calc(100vw - 32px));
  max-height: 80vh;
  overflow: auto;
  background: var(--default-window-bg);
  border: 1px solid var(--default-border-strong);
  border-radius: 0;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
  color: var(--default-text);
}

.shortcuts-dialog header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--default-border);
}

.shortcuts-dialog h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.shortcut-close {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
}

.shortcuts-dialog dl {
  margin: 0;
  padding: 8px 16px 16px;
}

.shortcuts-dialog dl > div {
  display: grid;
  grid-template-columns: 190px 1fr;
  gap: 12px;
  padding: 7px 0;
  border-bottom: 1px solid var(--default-border);
  font-size: 13px;
}

.shortcuts-dialog dt {
  color: var(--default-muted);
  font-family: Consolas, monospace;
  font-size: 12px;
}

.shortcuts-dialog dd {
  margin: 0;
}
</style>
