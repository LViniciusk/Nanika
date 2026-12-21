-- Schema canônico do Nanika. Gerado de uma instalação PostgreSQL 15 limpa.
-- Execute no schema de destino vazio. A aplicação registra a identidade na mesma transação.

CREATE FUNCTION maintain_user_file_count() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    UPDATE users u SET file_count = u.file_count + counts.total
                    FROM (SELECT user_id, COUNT(*) AS total FROM inserted_files GROUP BY user_id) counts
                    WHERE u.id = counts.user_id;
                ELSIF TG_OP = 'DELETE' THEN
                    UPDATE users u SET file_count = u.file_count - counts.total
                    FROM (SELECT user_id, COUNT(*) AS total FROM deleted_files GROUP BY user_id) counts
                    WHERE u.id = counts.user_id;
                ELSE
                    PERFORM id FROM users WHERE id IN (OLD.user_id, NEW.user_id)
                      ORDER BY id FOR NO KEY UPDATE;
                    UPDATE users SET file_count = file_count - 1 WHERE id = OLD.user_id;
                    UPDATE users SET file_count = file_count + 1 WHERE id = NEW.user_id;
                END IF;
                RETURN NULL;
            END;
            $$;

CREATE FUNCTION set_drive_item_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            BEGIN
                NEW.updated_at := CURRENT_TIMESTAMP;
                RETURN NEW;
            END;
            $$;

CREATE TABLE banned_ips (
    ip character varying(45) NOT NULL,
    expires_at timestamp without time zone NOT NULL,
    reason character varying(255)
);

CREATE TABLE file_chunks (
    id integer NOT NULL,
    file_id bigint NOT NULL,
    chunk_index integer NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);

CREATE SEQUENCE file_chunks_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE file_chunks_id_seq OWNED BY file_chunks.id;

CREATE TABLE files (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    folder_id bigint,
    encrypted_name text NOT NULL,
    name_hash character varying(128) NOT NULL,
    encrypted_fdk text NOT NULL,
    physical_path text,
    size_bytes bigint DEFAULT 0 NOT NULL,
    total_chunks integer DEFAULT 1 NOT NULL,
    uploaded_chunks_count integer DEFAULT 0 NOT NULL,
    is_upload_complete boolean DEFAULT false NOT NULL,
    is_hidden boolean DEFAULT false NOT NULL,
    is_external_cleanup_pending boolean DEFAULT false NOT NULL,
    storage_provider character varying(20) DEFAULT 'local'::character varying NOT NULL,
    external_file_id character varying(255),
    external_storage_id bigint,
    proxy_external_file_id character varying(255),
    proxy_physical_path text,
    proxy_size_bytes bigint,
    proxy_encrypted_fdk text,
    deleted_at timestamp without time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone,
    CONSTRAINT chk_files_external_cleanup_pending CHECK (((NOT is_external_cleanup_pending) OR (((storage_provider)::text = 'google_drive'::text) AND (is_upload_complete = false) AND (deleted_at IS NOT NULL) AND (external_file_id IS NULL) AND (external_storage_id IS NOT NULL) AND (folder_id IS NULL)))),
    CONSTRAINT chk_files_uploaded_chunks_count CHECK (((uploaded_chunks_count >= 0) AND (uploaded_chunks_count <= total_chunks))),
    CONSTRAINT files_storage_provider_check CHECK (((storage_provider)::text = ANY ((ARRAY['local'::character varying, 'google_drive'::character varying])::text[])))
);

CREATE SEQUENCE files_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE files_id_seq OWNED BY files.id;

CREATE TABLE folders (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    parent_id bigint,
    encrypted_name text NOT NULL,
    name_hash character varying(128) NOT NULL,
    deleted_at timestamp without time zone,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    encrypted_icon text,
    updated_at timestamp with time zone
);

CREATE SEQUENCE folders_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE folders_id_seq OWNED BY folders.id;

CREATE TABLE google_link_claims (
    user_id bigint NOT NULL,
    account_email character varying(255) NOT NULL,
    claim_id character varying(36) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE google_share_permissions (
    storage_id bigint NOT NULL,
    object_id text NOT NULL,
    permission_id text,
    retry_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE kasumi_vaults (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    name character varying(120) NOT NULL,
    root_folder_id character varying(256) NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    icon_color character varying(64)
);

CREATE SEQUENCE kasumi_vaults_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE kasumi_vaults_id_seq OWNED BY kasumi_vaults.id;

CREATE TABLE nanika_schema (
    singleton boolean NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    checksum text NOT NULL,
    CONSTRAINT nanika_schema_singleton_check CHECK (singleton)
);

CREATE TABLE pending_external_deletions (
    id integer NOT NULL,
    external_file_id character varying(255) NOT NULL,
    external_storage_id bigint NOT NULL,
    move_job_id bigint,
    attempts integer DEFAULT 0 NOT NULL,
    next_retry_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_error character varying(255),
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE SEQUENCE pending_external_deletions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE pending_external_deletions_id_seq OWNED BY pending_external_deletions.id;

CREATE TABLE pending_local_deletions (
    id bigint NOT NULL,
    move_job_id bigint NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_retry_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    last_error character varying(255)
);

CREATE SEQUENCE pending_local_deletions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE pending_local_deletions_id_seq OWNED BY pending_local_deletions.id;

CREATE TABLE pending_storage_move_reconciliations (
    move_job_id bigint NOT NULL,
    external_storage_id bigint NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_error character varying(255),
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT pending_storage_move_reconciliations_attempts_check CHECK ((attempts >= 0))
);

CREATE TABLE pinned_folders (
    user_id bigint NOT NULL,
    folder_id bigint NOT NULL,
    "position" integer NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE pubshare_items (
    id bigint NOT NULL,
    public_id character varying(32) NOT NULL,
    parent_id bigint,
    is_folder boolean DEFAULT false NOT NULL,
    name text NOT NULL,
    mime_type text DEFAULT 'application/octet-stream'::text NOT NULL,
    size_bytes bigint DEFAULT 0 NOT NULL,
    total_chunks integer DEFAULT 0 NOT NULL,
    uploaded_chunks integer DEFAULT 0 NOT NULL,
    status character varying(16) DEFAULT 'ready'::character varying NOT NULL,
    upload_token_hash text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    completed_at timestamp with time zone,
    encryption_key_wrapped text,
    thumbnail_mime text,
    icon character varying(64),
    CONSTRAINT pubshare_items_file_key_check CHECK (is_folder OR (encryption_key_wrapped IS NOT NULL AND encryption_key_wrapped <> '')),
    CONSTRAINT pubshare_items_size_bytes_check CHECK ((size_bytes >= 0)),
    CONSTRAINT pubshare_items_status_check CHECK (((status)::text = ANY ((ARRAY['uploading'::character varying, 'ready'::character varying])::text[]))),
    CONSTRAINT pubshare_items_total_chunks_check CHECK ((total_chunks >= 0)),
    CONSTRAINT pubshare_items_uploaded_chunks_check CHECK ((uploaded_chunks >= 0))
);

CREATE SEQUENCE pubshare_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE pubshare_items_id_seq OWNED BY pubshare_items.id;

CREATE TABLE pubshare_settings (
    id smallint NOT NULL,
    capacity_bytes bigint DEFAULT '32212254720'::bigint NOT NULL,
    retention_days integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT pubshare_settings_capacity_bytes_check CHECK ((capacity_bytes > 0)),
    CONSTRAINT pubshare_settings_id_check CHECK ((id = 1)),
    CONSTRAINT pubshare_settings_retention_days_check CHECK (((retention_days >= 0) AND (retention_days <= 3650)))
);

CREATE TABLE pubshare_upload_chunks (
    item_id bigint NOT NULL,
    chunk_index integer NOT NULL
);

CREATE TABLE share_access_logs (
    id bigint NOT NULL,
    share_id integer NOT NULL,
    file_id bigint NOT NULL,
    event character varying(16) NOT NULL,
    ip_prefix character varying(64),
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT share_access_logs_event_check CHECK (((event)::text = ANY ((ARRAY['view'::character varying, 'download'::character varying])::text[])))
);

CREATE SEQUENCE share_access_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE share_access_logs_id_seq OWNED BY share_access_logs.id;

CREATE TABLE share_transfers (
    token uuid NOT NULL,
    share_id integer NOT NULL,
    share_uuid character varying(7) NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE shared_links (
    id integer NOT NULL,
    file_id bigint NOT NULL,
    share_uuid character varying(7) NOT NULL,
    encrypted_name_fdk text NOT NULL,
    hourly_changes integer DEFAULT 1 NOT NULL,
    last_changed_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    expires_at timestamp without time zone,
    password_hash text,
    max_downloads integer,
    download_count integer DEFAULT 0 NOT NULL,
    access_count integer DEFAULT 0 NOT NULL,
    last_accessed_at timestamp without time zone,
    CONSTRAINT shared_links_encrypted_name_fdk_check CHECK ((encrypted_name_fdk <> ''::text)),
    CONSTRAINT shared_links_max_downloads_check CHECK (((max_downloads IS NULL) OR (max_downloads > 0)))
);

CREATE SEQUENCE shared_links_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE shared_links_id_seq OWNED BY shared_links.id;

CREATE TABLE storage_move_chunks (
    move_item_id bigint NOT NULL,
    chunk_index integer NOT NULL,
    size_bytes bigint NOT NULL,
    CONSTRAINT storage_move_chunks_chunk_index_check CHECK ((chunk_index >= 0)),
    CONSTRAINT storage_move_chunks_size_bytes_check CHECK ((size_bytes >= 0))
);

CREATE TABLE storage_move_items (
    id bigint NOT NULL,
    move_job_id bigint NOT NULL,
    file_id bigint NOT NULL,
    role character varying(16) NOT NULL,
    source_external_file_id character varying(255),
    target_external_file_id character varying(255),
    total_bytes bigint NOT NULL,
    transferred_bytes bigint DEFAULT 0 NOT NULL,
    status character varying(24) DEFAULT 'prepared'::character varying NOT NULL,
    CONSTRAINT storage_move_items_role_check CHECK (((role)::text = ANY ((ARRAY['original'::character varying, 'proxy'::character varying])::text[]))),
    CONSTRAINT storage_move_items_status_check CHECK (((status)::text = ANY ((ARRAY['prepared'::character varying, 'transferring'::character varying, 'target_uploaded'::character varying, 'completed'::character varying, 'cancelled'::character varying, 'failed'::character varying])::text[]))),
    CONSTRAINT storage_move_items_total_bytes_check CHECK ((total_bytes >= 0)),
    CONSTRAINT storage_move_items_transferred_bytes_check CHECK ((transferred_bytes >= 0))
);

CREATE SEQUENCE storage_move_items_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE storage_move_items_id_seq OWNED BY storage_move_items.id;

CREATE TABLE storage_move_jobs (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    file_id bigint NOT NULL,
    status character varying(24) DEFAULT 'prepared'::character varying NOT NULL,
    source_provider character varying(20) NOT NULL,
    source_external_storage_id bigint,
    target_provider character varying(20) NOT NULL,
    target_external_storage_id bigint,
    total_bytes bigint NOT NULL,
    transferred_bytes bigint DEFAULT 0 NOT NULL,
    reserved_bytes bigint DEFAULT 0 NOT NULL,
    error_code character varying(64),
    error_detail character varying(255),
    is_retryable boolean DEFAULT false NOT NULL,
    failure_stage character varying(24),
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT storage_move_jobs_failure_stage_check CHECK (((failure_stage IS NULL) OR ((failure_stage)::text = ANY ((ARRAY['prepare'::character varying, 'source_metadata'::character varying, 'source_read'::character varying, 'target_session'::character varying, 'target_write'::character varying, 'target_ack'::character varying, 'commit'::character varying, 'cleanup'::character varying])::text[])))),
    CONSTRAINT storage_move_jobs_reserved_bytes_check CHECK ((reserved_bytes >= 0)),
    CONSTRAINT storage_move_jobs_source_provider_check CHECK (((source_provider)::text = ANY ((ARRAY['local'::character varying, 'google_drive'::character varying])::text[]))),
    CONSTRAINT storage_move_jobs_status_check CHECK (((status)::text = ANY ((ARRAY['prepared'::character varying, 'transferring'::character varying, 'paused'::character varying, 'target_uploaded'::character varying, 'committing'::character varying, 'cleanup_pending'::character varying, 'completed'::character varying, 'cancelled'::character varying, 'failed'::character varying])::text[]))),
    CONSTRAINT storage_move_jobs_target_provider_check CHECK (((target_provider)::text = ANY ((ARRAY['local'::character varying, 'google_drive'::character varying])::text[]))),
    CONSTRAINT storage_move_jobs_total_bytes_check CHECK ((total_bytes >= 0)),
    CONSTRAINT storage_move_jobs_transferred_bytes_check CHECK ((transferred_bytes >= 0))
);

CREATE SEQUENCE storage_move_jobs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE storage_move_jobs_id_seq OWNED BY storage_move_jobs.id;

CREATE TABLE user_external_storages (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    provider character varying(20) DEFAULT 'google_drive'::character varying NOT NULL,
    account_email character varying(255),
    account_picture text,
    refresh_token text NOT NULL,
    root_folder_id character varying(255),
    is_unlinking boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);

CREATE SEQUENCE user_external_storages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE user_external_storages_id_seq OWNED BY user_external_storages.id;

CREATE TABLE user_sessions (
    session_id character varying(7) NOT NULL,
    user_id bigint,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    device_label character varying(80)
);

CREATE TABLE users (
    id bigint NOT NULL,
    username character varying(255) NOT NULL,
    email character varying(255) NOT NULL,
    password_hash character varying(255),
    auth_provider character varying(50) DEFAULT 'local'::character varying,
    provider_id character varying(255),
    full_name character varying(255),
    avatar_url text,
    is_email_verified boolean DEFAULT false NOT NULL,
    is_vault_initialized boolean DEFAULT false NOT NULL,
    vault_verification text,
    verification_token character varying(128),
    token_expires_at timestamp with time zone,
    max_storage_bytes bigint DEFAULT '5368709120'::bigint,
    used_storage_bytes bigint DEFAULT 0,
    max_files bigint DEFAULT 1000000 NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    deleted_at timestamp without time zone,
    registration_ip character varying(45),
    token_version integer DEFAULT 1,
    trash_retention_days integer DEFAULT 30 NOT NULL,
    file_count bigint DEFAULT 0 NOT NULL,
    CONSTRAINT users_file_count_check CHECK ((file_count >= 0)),
    CONSTRAINT users_max_files_check CHECK ((max_files >= 0)),
    CONSTRAINT users_trash_retention_days_check CHECK ((trash_retention_days = ANY (ARRAY[7, 30, 90]))),
    CONSTRAINT users_used_storage_bytes_check CHECK ((used_storage_bytes >= 0))
);

CREATE SEQUENCE users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE users_id_seq OWNED BY users.id;

ALTER TABLE ONLY file_chunks ALTER COLUMN id SET DEFAULT nextval('file_chunks_id_seq'::regclass);

ALTER TABLE ONLY files ALTER COLUMN id SET DEFAULT nextval('files_id_seq'::regclass);

ALTER TABLE ONLY folders ALTER COLUMN id SET DEFAULT nextval('folders_id_seq'::regclass);

ALTER TABLE ONLY kasumi_vaults ALTER COLUMN id SET DEFAULT nextval('kasumi_vaults_id_seq'::regclass);

ALTER TABLE ONLY pending_external_deletions ALTER COLUMN id SET DEFAULT nextval('pending_external_deletions_id_seq'::regclass);

ALTER TABLE ONLY pending_local_deletions ALTER COLUMN id SET DEFAULT nextval('pending_local_deletions_id_seq'::regclass);

ALTER TABLE ONLY pubshare_items ALTER COLUMN id SET DEFAULT nextval('pubshare_items_id_seq'::regclass);

ALTER TABLE ONLY share_access_logs ALTER COLUMN id SET DEFAULT nextval('share_access_logs_id_seq'::regclass);

ALTER TABLE ONLY shared_links ALTER COLUMN id SET DEFAULT nextval('shared_links_id_seq'::regclass);

ALTER TABLE ONLY storage_move_items ALTER COLUMN id SET DEFAULT nextval('storage_move_items_id_seq'::regclass);

ALTER TABLE ONLY storage_move_jobs ALTER COLUMN id SET DEFAULT nextval('storage_move_jobs_id_seq'::regclass);

ALTER TABLE ONLY user_external_storages ALTER COLUMN id SET DEFAULT nextval('user_external_storages_id_seq'::regclass);

ALTER TABLE ONLY users ALTER COLUMN id SET DEFAULT nextval('users_id_seq'::regclass);

ALTER TABLE ONLY banned_ips
    ADD CONSTRAINT banned_ips_pkey PRIMARY KEY (ip);

ALTER TABLE ONLY file_chunks
    ADD CONSTRAINT file_chunks_file_id_chunk_index_key UNIQUE (file_id, chunk_index);

ALTER TABLE ONLY file_chunks
    ADD CONSTRAINT file_chunks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY files
    ADD CONSTRAINT files_physical_path_key UNIQUE (physical_path);

ALTER TABLE ONLY files
    ADD CONSTRAINT files_pkey PRIMARY KEY (id);

ALTER TABLE ONLY files
    ADD CONSTRAINT files_proxy_physical_path_key UNIQUE (proxy_physical_path);

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY google_link_claims
    ADD CONSTRAINT google_link_claims_pkey PRIMARY KEY (user_id, account_email);

ALTER TABLE ONLY google_share_permissions
    ADD CONSTRAINT google_share_permissions_pkey PRIMARY KEY (storage_id, object_id);

ALTER TABLE ONLY kasumi_vaults
    ADD CONSTRAINT kasumi_vaults_pkey PRIMARY KEY (id);

ALTER TABLE ONLY kasumi_vaults
    ADD CONSTRAINT kasumi_vaults_user_id_root_folder_id_key UNIQUE (user_id, root_folder_id);

ALTER TABLE ONLY nanika_schema
    ADD CONSTRAINT nanika_schema_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY pending_external_deletions
    ADD CONSTRAINT pending_external_deletions_external_file_id_external_storag_key UNIQUE (external_file_id, external_storage_id);

ALTER TABLE ONLY pending_external_deletions
    ADD CONSTRAINT pending_external_deletions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY pending_local_deletions
    ADD CONSTRAINT pending_local_deletions_move_job_id_key UNIQUE (move_job_id);

ALTER TABLE ONLY pending_local_deletions
    ADD CONSTRAINT pending_local_deletions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY pending_storage_move_reconciliations
    ADD CONSTRAINT pending_storage_move_reconciliations_pkey PRIMARY KEY (move_job_id);

ALTER TABLE ONLY pinned_folders
    ADD CONSTRAINT pinned_folders_pkey PRIMARY KEY (user_id, folder_id);

ALTER TABLE ONLY pubshare_items
    ADD CONSTRAINT pubshare_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY pubshare_items
    ADD CONSTRAINT pubshare_items_public_id_key UNIQUE (public_id);

ALTER TABLE ONLY pubshare_settings
    ADD CONSTRAINT pubshare_settings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY pubshare_upload_chunks
    ADD CONSTRAINT pubshare_upload_chunks_pkey PRIMARY KEY (item_id, chunk_index);

ALTER TABLE ONLY share_access_logs
    ADD CONSTRAINT share_access_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY share_transfers
    ADD CONSTRAINT share_transfers_pkey PRIMARY KEY (token);

ALTER TABLE ONLY shared_links
    ADD CONSTRAINT shared_links_file_id_key UNIQUE (file_id);

ALTER TABLE ONLY shared_links
    ADD CONSTRAINT shared_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY shared_links
    ADD CONSTRAINT shared_links_share_uuid_key UNIQUE (share_uuid);

ALTER TABLE ONLY storage_move_chunks
    ADD CONSTRAINT storage_move_chunks_pkey PRIMARY KEY (move_item_id, chunk_index);

ALTER TABLE ONLY storage_move_items
    ADD CONSTRAINT storage_move_items_move_job_id_role_key UNIQUE (move_job_id, role);

ALTER TABLE ONLY storage_move_items
    ADD CONSTRAINT storage_move_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY storage_move_jobs
    ADD CONSTRAINT storage_move_jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY user_external_storages
    ADD CONSTRAINT user_external_storages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY user_sessions
    ADD CONSTRAINT user_sessions_pkey PRIMARY KEY (session_id);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_email_key UNIQUE (email);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_provider_id_key UNIQUE (provider_id);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_username_key UNIQUE (username);

ALTER TABLE ONLY users
    ADD CONSTRAINT users_verification_token_key UNIQUE (verification_token);

CREATE UNIQUE INDEX idx_external_storage_one_active_account ON user_external_storages USING btree (user_id, provider, account_email) WHERE ((is_unlinking = false) AND (account_email IS NOT NULL));

CREATE INDEX idx_files_external_storage ON files USING btree (external_storage_id) WHERE (external_storage_id IS NOT NULL);

CREATE INDEX idx_files_folder ON files USING btree (folder_id);

CREATE INDEX idx_files_google_sync_map ON files USING btree (user_id, external_storage_id, id) INCLUDE (external_file_id) WHERE ((deleted_at IS NULL) AND (external_file_id IS NOT NULL));

CREATE INDEX idx_files_pending_user ON files USING btree (user_id, id DESC) WHERE ((is_upload_complete = false) AND (deleted_at IS NULL) AND (is_hidden = false));

CREATE INDEX idx_files_storage_projection ON files USING btree (user_id, storage_provider, external_storage_id, folder_id, id) WHERE ((deleted_at IS NULL) AND (is_upload_complete = true) AND (is_hidden = false));

CREATE INDEX idx_files_trash_user ON files USING btree (user_id, deleted_at) WHERE (deleted_at IS NOT NULL);

CREATE INDEX idx_files_user_complete ON files USING btree (user_id, id) WHERE ((is_upload_complete = true) AND (deleted_at IS NULL));

CREATE INDEX idx_files_user_count ON files USING btree (user_id);

CREATE INDEX idx_files_user_folder_complete ON files USING btree (user_id, folder_id, id) WHERE ((is_upload_complete = true) AND (deleted_at IS NULL));

CREATE INDEX idx_files_trash_cursor ON files USING btree (user_id, id) WHERE deleted_at IS NOT NULL AND NOT is_external_cleanup_pending;

CREATE INDEX idx_folders_trash_user ON folders USING btree (user_id, deleted_at) WHERE (deleted_at IS NOT NULL);

CREATE INDEX idx_folders_user_parent ON folders USING btree (user_id, parent_id);

CREATE INDEX idx_folders_user_parent_active ON folders USING btree (user_id, parent_id) WHERE (deleted_at IS NULL);

CREATE INDEX idx_kasumi_vaults_user ON kasumi_vaults USING btree (user_id, id);

CREATE INDEX idx_pending_ext_del_retry ON pending_external_deletions USING btree (next_retry_at);

CREATE INDEX idx_pending_ext_del_storage ON pending_external_deletions USING btree (external_storage_id);

CREATE INDEX idx_pinned_folders_user_position ON pinned_folders USING btree (user_id, "position");

CREATE INDEX idx_pubshare_items_parent ON pubshare_items USING btree (parent_id);

CREATE INDEX idx_pubshare_items_status ON pubshare_items USING btree (status);

CREATE INDEX idx_pubshare_parent_ready_name ON pubshare_items USING btree (parent_id, is_folder DESC, lower(name)) WHERE ((status)::text = 'ready'::text);

CREATE INDEX idx_share_access_logs_share_time ON share_access_logs USING btree (share_id, created_at DESC);

CREATE INDEX idx_share_transfers_expiry ON share_transfers USING btree (expires_at);

CREATE INDEX idx_storage_move_active_user ON storage_move_jobs USING btree (user_id, updated_at) WHERE ((status)::text = ANY ((ARRAY['prepared'::character varying, 'transferring'::character varying, 'paused'::character varying, 'target_uploaded'::character varying, 'committing'::character varying, 'cleanup_pending'::character varying])::text[]));

CREATE UNIQUE INDEX idx_storage_move_one_active_file ON storage_move_jobs USING btree (file_id) WHERE ((status)::text = ANY ((ARRAY['prepared'::character varying, 'transferring'::character varying, 'paused'::character varying, 'target_uploaded'::character varying, 'committing'::character varying, 'cleanup_pending'::character varying])::text[]));

CREATE INDEX idx_storage_move_reconcile_due ON pending_storage_move_reconciliations USING btree (external_storage_id, next_attempt_at);

CREATE INDEX idx_storage_move_target_account ON storage_move_jobs USING btree (target_external_storage_id, status);

CREATE UNIQUE INDEX idx_unique_file_root_active ON files USING btree (user_id, name_hash) WHERE ((folder_id IS NULL) AND (deleted_at IS NULL));

CREATE UNIQUE INDEX idx_unique_file_sub_active ON files USING btree (user_id, folder_id, name_hash) WHERE ((folder_id IS NOT NULL) AND (deleted_at IS NULL));

CREATE UNIQUE INDEX idx_unique_folder_root_active ON folders USING btree (user_id, name_hash) WHERE ((parent_id IS NULL) AND (deleted_at IS NULL));

CREATE UNIQUE INDEX idx_unique_folder_sub_active ON folders USING btree (user_id, parent_id, name_hash) WHERE ((parent_id IS NOT NULL) AND (deleted_at IS NULL));

CREATE INDEX idx_user_sessions_user_created ON user_sessions USING btree (user_id, created_at DESC);

CREATE INDEX idx_users_reg_ip_created ON users USING btree (registration_ip, created_at);

CREATE TRIGGER drive_file_updated_at BEFORE UPDATE OF name_hash, folder_id, is_upload_complete ON files FOR EACH ROW WHEN ((((old.name_hash)::text IS DISTINCT FROM (new.name_hash)::text) OR (old.folder_id IS DISTINCT FROM new.folder_id) OR (old.is_upload_complete IS DISTINCT FROM new.is_upload_complete))) EXECUTE FUNCTION set_drive_item_updated_at();

CREATE TRIGGER drive_folder_updated_at BEFORE UPDATE OF name_hash, parent_id ON folders FOR EACH ROW WHEN ((((old.name_hash)::text IS DISTINCT FROM (new.name_hash)::text) OR (old.parent_id IS DISTINCT FROM new.parent_id))) EXECUTE FUNCTION set_drive_item_updated_at();

CREATE TRIGGER files_count_delete AFTER DELETE ON files REFERENCING OLD TABLE AS deleted_files FOR EACH STATEMENT EXECUTE FUNCTION maintain_user_file_count();

CREATE TRIGGER files_count_insert AFTER INSERT ON files REFERENCING NEW TABLE AS inserted_files FOR EACH STATEMENT EXECUTE FUNCTION maintain_user_file_count();

CREATE TRIGGER files_count_owner_change AFTER UPDATE OF user_id ON files FOR EACH ROW WHEN ((old.user_id IS DISTINCT FROM new.user_id)) EXECUTE FUNCTION maintain_user_file_count();

ALTER TABLE ONLY file_chunks
    ADD CONSTRAINT file_chunks_file_id_fkey FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE;

ALTER TABLE ONLY files
    ADD CONSTRAINT files_external_storage_id_fkey FOREIGN KEY (external_storage_id) REFERENCES user_external_storages(id) ON DELETE CASCADE;

ALTER TABLE ONLY files
    ADD CONSTRAINT files_folder_id_fkey FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE;

ALTER TABLE ONLY files
    ADD CONSTRAINT files_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE;

ALTER TABLE ONLY folders
    ADD CONSTRAINT folders_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY google_link_claims
    ADD CONSTRAINT google_link_claims_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY google_share_permissions
    ADD CONSTRAINT google_share_permissions_storage_id_fkey FOREIGN KEY (storage_id) REFERENCES user_external_storages(id) ON DELETE CASCADE;

ALTER TABLE ONLY kasumi_vaults
    ADD CONSTRAINT kasumi_vaults_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY pending_external_deletions
    ADD CONSTRAINT pending_external_deletions_move_job_id_fkey FOREIGN KEY (move_job_id) REFERENCES storage_move_jobs(id) ON DELETE CASCADE;

ALTER TABLE ONLY pending_local_deletions
    ADD CONSTRAINT pending_local_deletions_move_job_id_fkey FOREIGN KEY (move_job_id) REFERENCES storage_move_jobs(id) ON DELETE CASCADE;

ALTER TABLE ONLY pending_storage_move_reconciliations
    ADD CONSTRAINT pending_storage_move_reconciliations_external_storage_id_fkey FOREIGN KEY (external_storage_id) REFERENCES user_external_storages(id) ON DELETE CASCADE;

ALTER TABLE ONLY pending_storage_move_reconciliations
    ADD CONSTRAINT pending_storage_move_reconciliations_move_job_id_fkey FOREIGN KEY (move_job_id) REFERENCES storage_move_jobs(id) ON DELETE CASCADE;

ALTER TABLE ONLY pinned_folders
    ADD CONSTRAINT pinned_folders_folder_id_fkey FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE;

ALTER TABLE ONLY pinned_folders
    ADD CONSTRAINT pinned_folders_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY pubshare_items
    ADD CONSTRAINT pubshare_items_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES pubshare_items(id) ON DELETE CASCADE;

ALTER TABLE ONLY pubshare_upload_chunks
    ADD CONSTRAINT pubshare_upload_chunks_item_id_fkey FOREIGN KEY (item_id) REFERENCES pubshare_items(id) ON DELETE CASCADE;

ALTER TABLE ONLY share_access_logs
    ADD CONSTRAINT share_access_logs_file_id_fkey FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE;

ALTER TABLE ONLY share_access_logs
    ADD CONSTRAINT share_access_logs_share_id_fkey FOREIGN KEY (share_id) REFERENCES shared_links(id) ON DELETE CASCADE;

ALTER TABLE ONLY share_transfers
    ADD CONSTRAINT share_transfers_share_id_fkey FOREIGN KEY (share_id) REFERENCES shared_links(id) ON DELETE CASCADE;

ALTER TABLE ONLY shared_links
    ADD CONSTRAINT shared_links_file_id_fkey FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE;

ALTER TABLE ONLY storage_move_chunks
    ADD CONSTRAINT storage_move_chunks_move_item_id_fkey FOREIGN KEY (move_item_id) REFERENCES storage_move_items(id) ON DELETE CASCADE;

ALTER TABLE ONLY storage_move_items
    ADD CONSTRAINT storage_move_items_file_id_fkey FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE;

ALTER TABLE ONLY storage_move_items
    ADD CONSTRAINT storage_move_items_move_job_id_fkey FOREIGN KEY (move_job_id) REFERENCES storage_move_jobs(id) ON DELETE CASCADE;

ALTER TABLE ONLY storage_move_jobs
    ADD CONSTRAINT storage_move_jobs_file_id_fkey FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE;

ALTER TABLE ONLY storage_move_jobs
    ADD CONSTRAINT storage_move_jobs_source_external_storage_id_fkey FOREIGN KEY (source_external_storage_id) REFERENCES user_external_storages(id);

ALTER TABLE ONLY storage_move_jobs
    ADD CONSTRAINT storage_move_jobs_target_external_storage_id_fkey FOREIGN KEY (target_external_storage_id) REFERENCES user_external_storages(id);

ALTER TABLE ONLY storage_move_jobs
    ADD CONSTRAINT storage_move_jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY user_external_storages
    ADD CONSTRAINT user_external_storages_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ONLY user_sessions
    ADD CONSTRAINT user_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

INSERT INTO pubshare_settings (id, capacity_bytes, retention_days) VALUES (1, 32212254720, 0);

-- Differential Drive catalog. Serialize revisions only within an account.
CREATE TABLE drive_heads (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 0
);
CREATE TABLE drive_changes (
    user_id bigint NOT NULL REFERENCES drive_heads(user_id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    stamp uuid NOT NULL DEFAULT gen_random_uuid(),
    kind text NOT NULL,
    ids bigint[],
    PRIMARY KEY (user_id, revision),
    UNIQUE (user_id, stamp)
);
CREATE INDEX shared_links_expiry ON shared_links (expires_at, file_id) WHERE expires_at IS NOT NULL;

CREATE FUNCTION drive_init() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO drive_heads(user_id) VALUES (NEW.id);
    INSERT INTO drive_changes(user_id, revision, kind) VALUES (NEW.id, 0, 'reset');
    RETURN NEW;
END;
$$;
CREATE TRIGGER drive_init AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION drive_init();

CREATE FUNCTION drive_log(owner_id bigint, category text, items bigint[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE rev bigint;
BEGIN
    UPDATE drive_heads SET revision = revision + 1 WHERE user_id = owner_id RETURNING revision INTO rev;
    IF NOT FOUND THEN RETURN; END IF; -- account deletion
    INSERT INTO drive_changes(user_id, revision, kind, ids) VALUES (owner_id, rev, category, items);
    IF rev % 64 = 0 THEN
        DELETE FROM drive_changes WHERE user_id = owner_id AND revision <= rev - 512;
    END IF;
END;
$$;

-- Only active rows participate. On update, union the before/after sets
-- to cover owner changes, completion, soft deletion and restoration.
CREATE FUNCTION drive_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    r record;
    visible text := ' WHERE deleted_at IS NULL';
    source text;
BEGIN
    IF TG_TABLE_NAME = 'files' THEN
        visible := visible || ' AND is_upload_complete';
    END IF;
    source := 'SELECT user_id, id FROM affected' || visible;
    IF TG_OP = 'UPDATE' THEN
        source := source || ' UNION SELECT user_id, id FROM previous_rows' || visible;
    END IF;
    FOR r IN EXECUTE
        'SELECT user_id, CASE WHEN count(*) <= 500 THEN array_agg(id) END AS ids FROM ('
        || source || ') changes GROUP BY user_id ORDER BY user_id'
    LOOP
        PERFORM drive_log(r.user_id, TG_TABLE_NAME, r.ids);
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE FUNCTION drive_share_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
    FOR r IN SELECT user_id, array_agg(id) AS ids FROM files
             WHERE id IN (OLD.file_id, NEW.file_id) GROUP BY user_id ORDER BY user_id
    LOOP
        PERFORM drive_log(r.user_id, 'files', r.ids);
    END LOOP;
    RETURN NULL;
END;
$$;
CREATE TRIGGER drive_share AFTER INSERT OR DELETE OR UPDATE OF expires_at, file_id ON shared_links
    FOR EACH ROW EXECUTE FUNCTION drive_share_record();
CREATE TRIGGER sync_files_insert AFTER insert ON files REFERENCING NEW TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();
CREATE TRIGGER sync_files_update AFTER update ON files REFERENCING OLD TABLE AS previous_rows NEW TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();
CREATE TRIGGER sync_files_delete AFTER delete ON files REFERENCING OLD TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();
CREATE TRIGGER sync_folders_insert AFTER insert ON folders REFERENCING NEW TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();
CREATE TRIGGER sync_folders_update AFTER update ON folders REFERENCING OLD TABLE AS previous_rows NEW TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();
CREATE TRIGGER sync_folders_delete AFTER delete ON folders REFERENCING OLD TABLE AS affected FOR EACH STATEMENT EXECUTE FUNCTION drive_record();

-- BEGIN catalog hardening
-- A pending upload owns its name until cancellation or inactivity expiry.
CREATE UNIQUE INDEX pubshare_sibling_name ON pubshare_items (parent_id, lower(name)) NULLS NOT DISTINCT;
CREATE INDEX pubshare_inactive ON pubshare_items (updated_at, id) WHERE status = 'uploading';
CREATE INDEX pubshare_expired ON pubshare_items (completed_at, id)
    WHERE status = 'ready' AND NOT is_folder AND completed_at IS NOT NULL;

-- Both uploading and ready items count. A status transition does not reserve twice.
ALTER TABLE pubshare_settings ADD COLUMN used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0);
UPDATE pubshare_settings SET used_bytes = (
    SELECT coalesce(sum(size_bytes), 0) FROM pubshare_items WHERE NOT is_folder
) WHERE id=1;

CREATE FUNCTION adjust_pubshare_quota(delta_bytes bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF delta_bytes = 0 THEN RETURN; END IF;
    UPDATE pubshare_settings SET used_bytes = used_bytes + delta_bytes
    WHERE id = 1 AND (delta_bytes < 0 OR used_bytes <= capacity_bytes - delta_bytes);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'QUOTA_EXCEEDED' USING ERRCODE='NQ001';
    END IF;
END;
$$;

CREATE FUNCTION reserve_pubshare_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM adjust_pubshare_quota(coalesce(sum(size_bytes), 0)::bigint)
    FROM inserted_items WHERE NOT is_folder;
    RETURN NULL;
END;
$$;
CREATE TRIGGER reserve_pubshare_bytes AFTER INSERT ON pubshare_items
    REFERENCING NEW TABLE AS inserted_items FOR EACH STATEMENT EXECUTE FUNCTION reserve_pubshare_bytes();

CREATE FUNCTION resize_pubshare_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM adjust_pubshare_quota(
        (CASE WHEN NEW.is_folder THEN 0 ELSE NEW.size_bytes END) -
        (CASE WHEN OLD.is_folder THEN 0 ELSE OLD.size_bytes END));
    RETURN NULL;
END;
$$;
CREATE TRIGGER resize_pubshare_item AFTER UPDATE OF size_bytes, is_folder ON pubshare_items
    FOR EACH ROW EXECUTE FUNCTION resize_pubshare_item();

-- Durable outbox. Cascading deletes also fire the trigger. Item IDs are never recycled.
CREATE TABLE pubshare_pending_deletes (
    item_id bigint PRIMARY KEY,
    next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX pubshare_pending_due ON pubshare_pending_deletes (next_attempt_at, item_id);

CREATE FUNCTION queue_pubshare_deletes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM adjust_pubshare_quota(-coalesce(sum(size_bytes), 0)::bigint)
    FROM removed_items WHERE NOT is_folder;
    INSERT INTO pubshare_pending_deletes (item_id)
    SELECT id FROM removed_items WHERE NOT is_folder ON CONFLICT DO NOTHING;
    RETURN NULL;
END;
$$;
CREATE TRIGGER queue_pubshare_deletes AFTER DELETE ON pubshare_items
    REFERENCING OLD TABLE AS removed_items FOR EACH STATEMENT EXECUTE FUNCTION queue_pubshare_deletes();

-- A bounded differential history must fit both single uploads and large
-- statements. Account for at least four slots per event to bound row overhead.
-- Existing short histories expire with the first full rotation of the budget.
ALTER TABLE drive_heads ADD COLUMN change_weight bigint NOT NULL DEFAULT 0;
ALTER TABLE drive_changes ADD COLUMN end_weight bigint NOT NULL DEFAULT 0;
CREATE INDEX drive_changes_budget ON drive_changes(user_id,end_weight);

CREATE OR REPLACE FUNCTION drive_log(owner_id bigint, category text, items bigint[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    rev bigint;
    weight bigint;
    cost integer := greatest(4,cardinality(items));
BEGIN
    UPDATE drive_heads SET revision=revision+1, change_weight=change_weight+cost
        WHERE user_id=owner_id RETURNING revision,change_weight INTO rev,weight;
    IF NOT FOUND THEN RETURN; END IF;
    INSERT INTO drive_changes(user_id,revision,kind,ids,end_weight)
        VALUES (owner_id,rev,category,items,weight);
    IF weight>65536 AND (rev%64=0 OR cost>=64) THEN
        DELETE FROM drive_changes WHERE user_id=owner_id AND end_weight<weight-65536;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION drive_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    r record;
    visible text := ' WHERE deleted_at IS NULL';
    source text;
    opposite text;
    sibling_parent text;
    collision boolean;
BEGIN
    IF TG_TABLE_NAME = 'files' THEN
        visible := visible || ' AND is_upload_complete';
    END IF;
    source := 'SELECT user_id, id FROM affected' || visible;
    IF TG_OP = 'UPDATE' THEN
        source := source || ' UNION SELECT user_id, id FROM previous_rows' || visible;
    END IF;
    FOR r IN EXECUTE
        'SELECT user_id, CASE WHEN count(*) <= 16384 THEN array_agg(id) END AS ids FROM ('
        || source || ') changes GROUP BY user_id ORDER BY user_id'
    LOOP
        PERFORM drive_log(r.user_id, TG_TABLE_NAME, r.ids);
    END LOOP;
    IF TG_OP <> 'DELETE' THEN
        -- The active sibling indexes are per table. Check newly occupied
        -- names against the opposite kind after serializing on the head.
        -- A pending upload has no visible revision but already owns its name.
        IF TG_TABLE_NAME = 'files' THEN
            -- Progress and completion do not change an already reserved name.
            IF TG_OP = 'UPDATE' THEN
                IF NOT EXISTS (
                    SELECT FROM affected a LEFT JOIN previous_rows p ON p.id=a.id
                    WHERE a.deleted_at IS NULL AND
                        (p.id IS NULL OR p.deleted_at IS NOT NULL OR
                         (a.user_id,a.folder_id,a.name_hash) IS DISTINCT FROM
                         (p.user_id,p.folder_id,p.name_hash))
                ) THEN RETURN NULL; END IF;
            END IF;
            PERFORM user_id FROM drive_heads WHERE user_id IN
                (SELECT a.user_id FROM affected a WHERE NOT a.is_upload_complete AND a.deleted_at IS NULL)
                ORDER BY user_id FOR UPDATE;
            source := 'SELECT user_id,folder_id AS parent,name_hash FROM affected WHERE deleted_at IS NULL';
            opposite := 'folders';
            sibling_parent := 'parent_id';
        ELSE
            source := 'SELECT user_id,parent_id AS parent,name_hash FROM affected WHERE deleted_at IS NULL';
            opposite := 'files';
            sibling_parent := 'folder_id';
        END IF;
        IF TG_OP = 'UPDATE' THEN
            source := source || ' EXCEPT ' || replace(source,'affected','previous_rows');
        END IF;
        -- Check each claim against the appropriate partial index. A join
        -- planned before the first ANALYZE can otherwise rescan the entire
        -- transition table once per root folder during a bulk import.
        EXECUTE format($query$
            WITH claims AS (%1$s)
            SELECT EXISTS (
                SELECT FROM claims c WHERE CASE WHEN c.parent IS NULL THEN
                    EXISTS(SELECT FROM %2$I o WHERE o.user_id=c.user_id AND o.name_hash=c.name_hash
                        AND o.%3$I IS NULL AND o.deleted_at IS NULL)
                ELSE
                    EXISTS(SELECT FROM %2$I o WHERE o.user_id=c.user_id AND o.name_hash=c.name_hash
                        AND o.%3$I=c.parent AND o.deleted_at IS NULL)
                END
            )
        $query$,source,opposite,sibling_parent) INTO collision;
        IF collision THEN
            RAISE unique_violation USING MESSAGE='DRIVE_SIBLING_NAME_CONFLICT';
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

-- A folder window may have to fetch a pin outside the current path.
CREATE FUNCTION drive_pin_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        PERFORM drive_log(OLD.user_id,'pins',ARRAY[OLD.folder_id]);
    END IF;
    IF TG_OP <> 'DELETE' THEN
        PERFORM drive_log(NEW.user_id,'pins',ARRAY[NEW.folder_id]);
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER drive_pins AFTER INSERT OR DELETE OR UPDATE OF user_id,folder_id ON pinned_folders
    FOR EACH ROW EXECUTE FUNCTION drive_pin_record();
