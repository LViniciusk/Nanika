#include "modules/drive/catalog_mutations.hpp"
#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/FileManager.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>
#include <future>
#include <catch2/matchers/catch_matchers_string.hpp>

TEST_CASE("API Tree - Sincronização do Drive", "[api][tree]") {
    std::string conn_str = get_secure_conn_string();
    DatabasePool pool(2, conn_str);
    MockEmailService mock_email;
    AuthService auth("Confeso_que_hoje_eu_te_amo_muito_mais_que_ontem", "carai_a_dois_meses_atras_eu_nem_usava_emoji", &mock_email);
    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool);
    
    ApiRouter router(pool, auth, folder_mgr, &file_mgr);

    int user_a_id = 0;
    int user_b_id = 0;
    uint64_t first_file_id = 0;
    uint64_t second_file_id = 0;

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('tree_user_A', 'tree_user_B')");
        
        auto res_a = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('tree_user_A', 'tree_user_A@test.com', 'hash_a', true) RETURNING id");
        user_a_id = res_a[0][0].as<int>();

        auto res_b = txn.exec("INSERT INTO users (username, email, password_hash, is_email_verified) VALUES ('tree_user_B', 'tree_user_B@test.com', 'hash_b', true) RETURNING id");
        user_b_id = res_b[0][0].as<int>();
        

        auto f1_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "root1_enc", "hash1"});
        int f1_a_id = f1_a[0][0].as<int>();
        
        auto f2_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash, parent_id) VALUES ($1, $2, $3, $4) RETURNING id", pqxx::params{user_a_id, "sub1_enc", "hash2", f1_a_id});
        int f2_a_id = f2_a[0][0].as<int>();

        auto f3_a = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_a_id, "root2_enc", "hash3"});
        int f3_a_id = f3_a[0][0].as<int>();


        auto f1_b = txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) VALUES ($1, $2, $3) RETURNING id", pqxx::params{user_b_id, "b_root_enc", "hashb"});
        int f1_b_id = f1_b[0][0].as<int>();


        first_file_id = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, f1_a_id, "file1_a", "fhash1", "mock_fdk", 100, 1, true}).one_field().as<uint64_t>();
        second_file_id = txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", pqxx::params{user_a_id, f2_a_id, "file2_a", "fhash2", "mock_fdk", 200, 1, true}).one_field().as<uint64_t>();
        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{user_a_id, f3_a_id, "file3_a", "fhash3", "mock_fdk", 300, 1, true});


        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_a_id, f1_a_id, "ghost_a", "fhash_ghost", "mock_fdk", 400, 1, false});


        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_b_id, f1_b_id, "file1_b", "fhash_b1", "mock_fdk", 100, 1, true});
        txn.exec("INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, size_bytes, total_chunks, is_upload_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", pqxx::params{
            user_b_id, f1_b_id, "file2_b", "fhash_b2", "mock_fdk", 200, 1, true});

        txn.commit();
    }

    std::string token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
    std::string token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));

    auto catalog = [&](const std::string& token, const std::string& since = "") {
        crow::request req;
        req.url = "/tree?since=" + since;
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token);
        auto res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        return crow::json::load(res.body);
    };

    const auto load = [&](std::string query, int code = 200) {
        crow::request req;
        req.url = "/tree?" + query;
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);
        const auto res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == code);
        return crow::json::load(res.body);
    };

    SECTION("A janela da pasta separa capas, ancestrais e cursores por conta") {
        const auto first = load("folder_scope=0&file_limit=1");
        REQUIRE(first["folders"].size() == 1);
        REQUIRE(first["files"].size() == 1);
        REQUIRE(first["files"][0]["id"].u() == first_file_id);
        REQUIRE(first["has_more"].b());
        REQUIRE(first["scope_cursor"]["files"].u() == 0);
        const auto folder = std::to_string(first["scope_cursor"]["folders"].u());
        const auto second = load("folder_scope=0&file_limit=1&after_folder_id="+folder);
        REQUIRE_FALSE(second["has_more"].b());
        REQUIRE(second["folders"].size() == 1);
        REQUIRE(second["files"].size() == 1);
        REQUIRE(second["files"][0]["encrypted_name"].s() == "file3_a");
        const auto sub = load("folder_scope="+folder+"&file_limit=1");
        REQUIRE_FALSE(sub["has_more"].b());
        REQUIRE(sub["folders"].size() == 2);
        REQUIRE(sub["files"].size() == 2);
        const auto unchanged = load("folder_scope="+folder+"&since="+std::string(sub["revision"].s()));
        REQUIRE(unchanged["delta"].b());
        REQUIRE(unchanged["files"].size() == 0);
        const auto other = catalog(token_b);
        const auto missing = load("folder_scope="+std::to_string(other["folders"][0]["id"].u()));
        REQUIRE(missing["folder_missing"].b());
        REQUIRE(missing["folders"].size() == 0);
        REQUIRE(missing["files"].size() == 0);
        load("folder_scope=-1",400);
        load("after_folder_id=1",400);
        load("folder_scope=0&include_folders=false",400);
        load("folder_scope=0&preview_folder=0",400);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO files(user_id,folder_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,"
                "total_chunks,is_upload_complete) VALUES ($1,$2,'another','test_window','key',10,1,true)",
                pqxx::params{user_a_id,folder});
            txn.commit();
        }
        const auto changed=load("folder_scope="+folder+"&file_limit=1&since="+std::string(sub["revision"].s()));
        REQUIRE_FALSE(changed.has("delta"));
        REQUIRE(changed["has_more"].b());
        REQUIRE(changed["scope_cursor"]["files"].u()==first_file_id);
        const auto next=load("folder_scope="+folder+"&file_limit=1&after_id="+std::to_string(first_file_id)+
            "&after_folder_id="+std::to_string(changed["scope_cursor"]["folders"].u()));
        REQUIRE(next["files"].size()==1);
        REQUIRE(next["files"][0]["encrypted_name"].s()=="another");
        REQUIRE_FALSE(next["has_more"].b());
    }

    SECTION("Revisao isola contas, ignora rollback e inclui remocoes") {
        const std::string start = catalog(token_a)["revision"].s();
        REQUIRE_FALSE(catalog(token_b, start).has("delta"));
        REQUIRE_FALSE(catalog(token_a, "invalid").has("delta"));
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='aborted' WHERE id=$1", pqxx::params{first_file_id});
        }
        auto empty = catalog(token_a, start);
        REQUIRE(empty["delta"].b());
        REQUIRE(empty["changed_files"].size() == 0);
        REQUIRE(empty["folders"].size() == 0);
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='edited' WHERE id=$1", pqxx::params{first_file_id});
            txn.exec("DELETE FROM files WHERE id=$1", pqxx::params{second_file_id});
            txn.exec("UPDATE folders SET deleted_at=now() WHERE user_id=$1 AND name_hash='hash2'", pqxx::params{user_a_id});
            txn.commit();
        }
        auto delta = catalog(token_a, start);
        REQUIRE(delta["changed_files"].size() == 2);
        REQUIRE(delta["files"].size() == 1);
        REQUIRE(delta["files"][0]["encrypted_name"].s() == "edited");
        REQUIRE(delta["changed_folders"].size() == 1);
        REQUIRE(delta["folders"].size() == 0);
        REQUIRE(catalog(token_a, delta["revision"].s())["changed_files"].size() == 0);
    }

    SECTION("A revisao fica fixa e uma nova escrita entra na proxima sincronizacao") {
        const std::string start = catalog(token_a)["revision"].s();
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO folders (user_id, encrypted_name, name_hash) SELECT $1, 'new', 'x'||i FROM generate_series(1,501) i", pqxx::params{user_a_id});
            txn.commit();
        }
        const auto page = catalog(token_a, start);
        REQUIRE(page["delta"].b());
        REQUIRE(page["has_more"].b());
        REQUIRE(page["changed_folders"].size()==500);
        REQUIRE(page["folders"].size()==500);
        const std::string cursor=page["delta_cursor"].s();
        REQUIRE(cursor=="1."+std::to_string(page["changed_folders"][499].u()));
        const std::string head=page["revision"].s();
        const auto suffix="&until="+head+"&after_change="+cursor;
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='next' WHERE id=$1",pqxx::params{first_file_id});
            txn.exec("INSERT INTO folders (user_id,encrypted_name,name_hash) VALUES ($1,'next','new_dir')",
                     pqxx::params{user_a_id});
            txn.commit();
        }
        const auto last=catalog(token_a,start+suffix);
        REQUIRE(last["delta"].b());
        REQUIRE(last["revision"].s()==head);
        REQUIRE_FALSE(last["has_more"].b());
        REQUIRE_FALSE(last.has("delta_cursor"));
        REQUIRE(last["files"].size()==0);
        REQUIRE(last["folders"].size()==1);
        REQUIRE(last["changed_folders"][0].u()>page["changed_folders"][499].u());
        const auto next=catalog(token_a,head);
        REQUIRE(next["files"].size()==1);
        REQUIRE(next["folders"].size()==1);
        const auto foreign=catalog(token_b,start+suffix);
        REQUIRE_FALSE(foreign.has("delta"));
        REQUIRE(foreign["folders"].size()==1);
        load("since="+start+"&until="+head,400);
        load("since="+start+"&after_change="+cursor,400);
        load("since="+start+"&until="+head+"&after_change=0.0",400);
        load("since="+start+suffix+"&after_id=3",400);
        load("since="+start+suffix+"&include_folders=false",400);
        load("since="+start+suffix+"&preview_folder=0",400);
        load("since="+start+"&until=invalid&after_change="+cursor,400);
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM drive_changes WHERE stamp=$1::uuid",pqxx::params{start.substr(0,36)});
            txn.commit();
        }
        auto rebuilt=catalog(token_a,start+suffix);
        REQUIRE_FALSE(rebuilt.has("delta"));
        REQUIRE(rebuilt["folders"].size()==505);
        REQUIRE(rebuilt["files"].size()==3);
    }

    SECTION("Dez mil eventos individuais com exclusoes atravessam o cursor sem perder IDs") {
        const std::string base=catalog(token_a)["revision"].s();
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("SELECT drive_log($1,'files',ARRAY[i::bigint]) FROM generate_series(10000001,10010000) i",
                     pqxx::params{user_a_id});
            txn.exec("UPDATE folders SET encrypted_name='new' WHERE user_id=$1 AND name_hash='hash1'",
                     pqxx::params{user_a_id});
            txn.commit();
        }
        std::string query=base, frozen;
        int last_id=10000000;
        for (int n=0;n<=20;++n) {
            const auto data=catalog(token_a,query);
            if (n==0) frozen=data["revision"].s();
            REQUIRE(data["revision"].s()==frozen);
            REQUIRE(data["delta"].b());
            REQUIRE(data["has_more"].b()==(n<20));
            REQUIRE(data["files"].size()==0);
            REQUIRE(data["changed_files"].size()==(n<20 ? 500 : 0));
            REQUIRE(data["folders"].size()==(n<20 ? 0 : 1));
            for (const auto& id:data["changed_files"]) REQUIRE(id.i()==++last_id);
            if (n<20) query=base+"&until="+frozen+"&after_change="+std::string(data["delta_cursor"].s());
        }
        REQUIRE(last_id==10010000);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM drive_changes WHERE user_id=$1 AND revision=(SELECT max(revision)-2 "
                     "FROM drive_changes WHERE user_id=$1)",pqxx::params{user_a_id});
            txn.commit();
        }
        REQUIRE_FALSE(catalog(token_a,query).has("delta"));
    }

    SECTION("A pasta sem subpastas recebe alteracoes locais e perde arquivos movidos para fora") {
        const auto folder=catalog(token_a)["files"][1]["folder_id"].u();
        const auto query="folder_scope="+std::to_string(folder);
        const auto page=load(query);
        REQUIRE(page["files"].size()==1);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET folder_id=NULL WHERE id=$1",pqxx::params{second_file_id});
            txn.exec("UPDATE files SET encrypted_name='elsewhere' WHERE id=$1",pqxx::params{first_file_id});
            txn.exec("INSERT INTO files (user_id,folder_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,total_chunks,is_upload_complete) "
                     "VALUES($1,$2,'local','fresh','key',1,1,true)",pqxx::params{user_a_id,folder});
            txn.commit();
        }
        const auto delta=load(query+"&since="+std::string(page["revision"].s()));
        REQUIRE(delta["delta"].b());
        REQUIRE(delta["changed_files"].size()==3);
        REQUIRE(delta["files"].size()==1);
        REQUIRE(delta["files"][0]["encrypted_name"].s()=="local");
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO pinned_folders (user_id,folder_id,position) "
                     "SELECT user_id,id,0 FROM folders WHERE user_id=$1 AND name_hash='hash3'",pqxx::params{user_a_id});
            txn.commit();
        }
        const auto refresh=load(query+"&since="+std::string(delta["revision"].s()));
        REQUIRE_FALSE(refresh.has("delta"));
        REQUIRE(refresh["folders"].size()==3);
    }

    SECTION("Um evento maior que o limite de retencao pede reconstrucao") {
        const std::string base=catalog(token_a)["revision"].s();
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO files(user_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,total_chunks,is_upload_complete) "
                     "SELECT $1,'overflow','new'||i,'fdk',1,1,true FROM generate_series(1,16385) i",pqxx::params{user_a_id});
            txn.commit();
        }
        const auto data=catalog(token_a,base);
        REQUIRE_FALSE(data.has("delta"));
        REQUIRE(data["has_more"].b());
    }

    SECTION("Expiracao sem escrita, upload incompleto e historico podado") {
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("INSERT INTO shared_links(file_id, share_uuid, encrypted_name_fdk, expires_at) "
                     "VALUES ($1,'revTest','name',now()-interval '2 seconds')",pqxx::params{first_file_id});
            txn.commit();
        }
        const std::string stamp = catalog(token_a)["revision"].s();
        auto expired = catalog(token_a, stamp.substr(0, 37) + "1");
        REQUIRE(expired["delta"].b());
        REQUIRE(expired["files"].size() == 1);
        REQUIRE_FALSE(expired["files"][0]["has_active_public_share"].b());
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET encrypted_name='pending' WHERE user_id=$1 AND NOT is_upload_complete", pqxx::params{user_a_id});
            txn.commit();
        }
        REQUIRE(catalog(token_a, stamp)["changed_files"].size() == 0);
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("SELECT drive_log($1,'files',ARRAY[$2::bigint]) FROM generate_series(1,16640)", pqxx::params{user_a_id,first_file_id});
            txn.commit();
        }
        REQUIRE_FALSE(catalog(token_a, stamp).has("delta"));
    }

    SECTION("Movimento coletivo preserva ordem, metadados, isolamento e atomicidade") {
        using nanika::drive::mutate_batch;
        const auto initial=catalog(token_a);
        const auto first_parent=initial["files"][0]["folder_id"].u();
        const auto foreign_parent=catalog(token_b)["folders"][0]["id"].u();
        const auto move = [&](uint64_t owner, uint64_t target, const std::string& previous) {
            const auto body=std::string(R"({"action":"move","target":)")+
                (target ? std::to_string(target) : "null")+R"(,"items":[{"kind":"file","id":)"+
                std::to_string(second_file_id)+R"(,"previous_encrypted_name":"file2_a"},{"kind":"file","id":)"+
                std::to_string(first_file_id)+R"(,"previous_encrypted_name":")"+previous+R"("}]})";
            return mutate_batch(pool,owner,body);
        };
        REQUIRE(move(user_b_id,0,"file1_a").code==404);
        REQUIRE(move(user_a_id,foreign_parent,"file1_a").code==404);
        REQUIRE(move(user_a_id,0,"stale").code==409);
        const auto unchanged=catalog(token_a,initial["revision"].s());
        REQUIRE(unchanged["changed_files"].size()==0);
        const auto to_folder=move(user_a_id,first_parent,"file1_a");
        REQUIRE(to_folder.code==200);
        auto data=crow::json::load(to_folder.body);
        REQUIRE(data["items"].size()==2);
        REQUIRE(data["items"][0]["id"].u()==second_file_id);
        REQUIRE(data["items"][0]["folder_id"].u()==first_parent);
        REQUIRE(data["items"][0]["kind"].s()=="file");
        REQUIRE(data["items"][0]["name_hash"].s()=="fhash2");
        REQUIRE(data["items"][0]["encrypted_name"].s()=="file2_a");
        REQUIRE(data["items"][0].has("updated_at"));
        REQUIRE(data["items"][1]["id"].u()==first_file_id);
        const auto changed=catalog(token_a,initial["revision"].s());
        REQUIRE(changed["changed_files"].size()==1);
        REQUIRE(changed["changed_files"][0].u()==second_file_id);
        const auto against_file=[&] {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            auto id=txn.exec("INSERT INTO files (user_id,encrypted_name,name_hash,encrypted_fdk,size_bytes,total_chunks) "
                 "VALUES($1,'pending','fhash1','key',1,1) RETURNING id",pqxx::params{user_a_id}).one_field().as<int>();
            txn.commit();
            return id;
        }();
        REQUIRE(move(user_a_id,0,"file1_a").code==409);
        REQUIRE(catalog(token_a,changed["revision"].s())["changed_files"].size()==0);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM files WHERE id=$1",pqxx::params{against_file});
            txn.commit();
        }
        auto conflict=folder_mgr.create_folder(user_a_id,std::nullopt,"conflicting","fhash2");
        REQUIRE(move(user_a_id,0,"file1_a").code==409);
        const auto old=catalog(token_a);
        REQUIRE(old["files"][0]["folder_id"].u()==first_parent);
        REQUIRE(old["files"][1]["folder_id"].u()==first_parent);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE folders SET deleted_at=now() WHERE id=$1",pqxx::params{conflict});
            txn.commit();
        }
        const auto root=move(user_a_id,0,"file1_a");
        REQUIRE(root.code==200);
        REQUIRE(crow::json::load(root.body)["items"][0]["folder_id"].t()==crow::json::type::Null);
        REQUIRE_THROWS_WITH(folder_mgr.create_folder(user_a_id,std::nullopt,"late","fhash1"),
                            "FOLDER_ALREADY_EXISTS");
    }

    SECTION("Dois movimentos concorrentes disputam o mesmo nome e somente um vence") {
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET name_hash='same' WHERE id IN ($1,$2)",pqxx::params{first_file_id,second_file_id});
            txn.commit();
        }
        const auto move=[&](uint64_t id, std::string name) {
            const auto body=std::string(R"({"action":"move","target":null,"items":[{"kind":"file","id":)")+
                std::to_string(id)+R"(,"previous_encrypted_name":")"+name+R"("}]})";
            return nanika::drive::mutate_batch(pool,user_a_id,body).code;
        };
        auto a=std::async(std::launch::async,move,first_file_id,"file1_a");
        auto b=std::async(std::launch::async,move,second_file_id,"file2_a");
        const int left=a.get(),right=b.get();
        REQUIRE(((left==200 && right==409) || (left==409 && right==200)));
        auto conn=pool.acquire_connection();
        pqxx::read_transaction txn(*conn);
        REQUIRE(txn.exec("SELECT count(*) FROM files WHERE user_id=$1 AND name_hash='same' AND folder_id IS NULL",
                      pqxx::params{user_a_id}).one_field().as<int>()==1);
    }

    SECTION("O vencimento entre duas paginas e retomado pela revisao seguinte") {
        {
            auto conn=pool.acquire_connection();
            pqxx::work tx(*conn);
            tx.exec("INSERT INTO shared_links(file_id,share_uuid,encrypted_name_fdk,expires_at) "
                    "VALUES($1,'clkExp1','name',now()+interval '1 second')",pqxx::params{first_file_id});
            tx.commit();
        }
        const std::string start=catalog(token_a)["revision"].s();
        {
            auto conn=pool.acquire_connection();
            pqxx::work tx(*conn);
            tx.exec("SELECT drive_log($1,'files',ARRAY(SELECT i::bigint FROM generate_series(1000001,1000501) i))",
                    pqxx::params{user_a_id});
            tx.commit();
        }
        const auto first=catalog(token_a,start);
        REQUIRE(first["has_more"].b());
        REQUIRE(first["files"].size()==0);
        const std::string until=first["revision"].s();
        {
            auto conn=pool.acquire_connection();
            pqxx::nontransaction tx(*conn);
            tx.exec("SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-now()))+0.01) FROM shared_links "
                    "WHERE share_uuid='clkExp1'");
        }
        auto last=catalog(token_a,start+"&until="+until+"&after_change="+std::string(first["delta_cursor"].s()));
        REQUIRE(last["changed_files"].size()==1);
        REQUIRE(last["revision"].s()==until);
        REQUIRE_FALSE(last["has_more"].b());
        const auto expiry=catalog(token_a,until);
        REQUIRE(expiry["changed_files"].size()==1);
        REQUIRE(expiry["files"][0]["id"].u()==first_file_id);
        REQUIRE_FALSE(expiry["files"][0]["has_active_public_share"].b());
    }

    SECTION("A reserva de nome cobre arquivo pendente e pasta no mesmo diretorio") {
        const auto folder=catalog(token_a)["files"][1]["folder_id"].u();
        const auto before=file_mgr.get_user_quota(user_a_id).dump();
        const auto folder_id=folder_mgr.create_folder(user_a_id,folder,"same-folder","pending-1");
        REQUIRE_THROWS_WITH(file_mgr.init_upload(user_a_id,folder,"other","pending-1","fdk",3,1),
                            "FILE_ALREADY_EXISTS");
        REQUIRE(file_mgr.get_user_quota(user_a_id).dump()==before);
        const int id=file_mgr.init_upload(user_a_id,folder,"pending","pending-2","fdk",3,1);
        REQUIRE(id>0);
        REQUIRE_THROWS_WITH(folder_mgr.create_folder(user_a_id,folder,"other","pending-2"),
                            "FOLDER_ALREADY_EXISTS");
        REQUIRE(folder_mgr.create_folder(user_a_id,folder_id,"other","pending-2")>0);
    }

    SECTION("Arquivo e pasta concorrentes nao reservam o mesmo nome") {
        const auto folder=catalog(token_a)["files"][1]["folder_id"].u();
        auto file=std::async(std::launch::async,[&] {
            try { return file_mgr.init_upload(user_a_id,folder,"pending","disputed","fdk",1,1)>0; }
            catch (const std::runtime_error& e) {
                if (std::string_view(e.what())!="FILE_ALREADY_EXISTS") throw;
                return false;
            }
        });
        auto directory=std::async(std::launch::async,[&] {
            try { return folder_mgr.create_folder(user_a_id,folder,"directory","disputed")>0; }
            catch (const std::runtime_error& e) {
                if (std::string_view(e.what())!="FOLDER_ALREADY_EXISTS") throw;
                return false;
            }
        });
        const bool got_file=file.get(), got_folder=directory.get();
        REQUIRE(got_file!=got_folder);
    }

    SECTION("Mutacoes atomicas com arquivos e pastas, isolamento e conflitos") {
        using nanika::drive::mutate_batch;
        auto run = [&](const std::string& body) { return mutate_batch(pool,user_a_id,body).code; };
        auto read_name = [&]() {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            return txn.exec("SELECT encrypted_name FROM files WHERE id=$1",pqxx::params{first_file_id}).one_field().as<std::string>();
        };
        const auto file = std::to_string(first_file_id);
        const auto second = std::to_string(second_file_id);
        const std::string folder = std::to_string(catalog(token_a)["folders"][0]["id"].i());
        const std::string rename = R"({"action":"rename","items":[{"kind":"file","id":)" + file +
            R"(,"previous_encrypted_name":"file1_a","encrypted_name":"new","name_hash":"h_new"},)";
        const std::string rename_folder = R"({"kind":"folder","id":)" + folder +
            R"(,"previous_encrypted_name":"wrong","encrypted_name":"new2","name_hash":"h_new2"}]})";
        REQUIRE(run(rename+rename_folder)==409);
        REQUIRE(read_name()=="file1_a");
        auto success=rename+R"({"kind":"file","id":)" + second +
            R"(,"previous_encrypted_name":"file2_a","encrypted_name":"edited","name_hash":"edited"}]})";
        REQUIRE(mutate_batch(pool,user_b_id,success).code==404);
        REQUIRE(run(success)==200);
        REQUIRE(read_name()=="new");
        REQUIRE(run(success)==409);
        const auto row=R"({"kind":"file","id":)"+file+R"(,"previous_encrypted_name":"new"})";
        const auto move=R"({"action":"move","target":null,"items":[)"+row+",";
        REQUIRE(run(move+row+"]}")==400);
        REQUIRE(run(move+R"({"kind":"file","id":)"+second+R"(,"previous_encrypted_name":"edited"}]})")==200);
        REQUIRE(run(R"({"action":"move","target":null,"items":[{"id":0,"kind":"file"}]})")==400);
        REQUIRE(run(R"({"action":"restore","items":[]})")==400);
        {
            auto conn=pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("UPDATE files SET deleted_at=now() WHERE id IN ($1,$2)",pqxx::params{first_file_id,second_file_id});
            txn.commit();
        }
        const auto restore=R"({"action":"restore","items":[{"kind":"file","id":)"+file+R"(},{"kind":"file","id":)"+second+"}]}";
        REQUIRE(run(restore)==200);
        REQUIRE(catalog(token_a)["files"].size()==3);
    }

    SECTION("Sem Token") {
        crow::request req;
        req.url = "/tree";
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 401);
    }

    SECTION("Sem Parametros de Paginacao") {
        crow::request req;
        req.url = "/tree";
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        

        REQUIRE(res.code == 200);
    }

    SECTION("Sucesso - Paginacao Pagina 1") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=0";

        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("folders"));
        REQUIRE(body.has("files"));
        REQUIRE(body.has("has_more"));
        
        REQUIRE(body["folders"].size() == 3);
        
        REQUIRE(body["files"].size() == 2);
        REQUIRE(body["has_more"].b());
    }

    SECTION("A paginação usa somente o cursor do último arquivo") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token_a);
        req.url_params = crow::query_string("?file_limit=2&after_id=0");
        const auto first = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(first.code == 200);
        const auto page = crow::json::load(first.body);
        REQUIRE(page["files"].size() == 2);
        REQUIRE(page["has_more"].b());

        const auto cursor = page["files"][1]["id"].u();
        req.url_params = crow::query_string("?file_limit=2&include_folders=false&after_id=" +
                                            std::to_string(cursor));
        const auto next = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(next.code == 200);
        const auto second_page = crow::json::load(next.body);
        REQUIRE(second_page["files"].size() == 1);
        REQUIRE(second_page["files"][0]["id"].u() > cursor);
        REQUIRE_FALSE(second_page["has_more"].b());

        for (const auto* query : {"?after_id=-1", "?file_offset=100", "?file_offset=0&after_id=0", "?limit=100&offset=0"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(router.drive_routes_for_testing().handle_get_tree(req).code == 400);
        }
    }

    SECTION("Sucesso - Paginacao Pagina 2") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);
        
        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body.has("folders"));
        REQUIRE(body.has("files"));
        REQUIRE(body.has("has_more"));
        
        REQUIRE(body["folders"].size() == 3);
        
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Paginacao sem pastas explicita a autoridade da consulta") {
        crow::request req;
        req.url = "/tree?file_limit=2&include_folders=false&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["folders"].size() == 0);
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Paginacao com pastas explicitas preserva o contrato") {
        crow::request req;
        req.url = "/tree?file_limit=2&include_folders=true&after_id=" + std::to_string(second_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["folders"].size() == 3);
        REQUIRE(body["files"].size() == 1);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Limite exato nao inventa uma pagina seguinte") {
        crow::request req;
        req.url = "/tree?file_limit=2&after_id=" + std::to_string(first_file_id);
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 200);
        auto body = crow::json::load(res.body);
        REQUIRE(body["files"].size() == 2);
        REQUIRE_FALSE(body["has_more"].b());
    }

    SECTION("Booleano de pastas invalido") {
        crow::request req;
        req.url = "/tree?include_folders=yes";
        req.url_params = crow::query_string(req.url.substr(req.url.find('?')));
        req.add_header("Authorization", "Bearer " + token_a);

        crow::response res = router.drive_routes_for_testing().handle_get_tree(req);
        REQUIRE(res.code == 400);
    }

    SECTION("A página rejeita limites fora do contrato") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token_a);
        for (const auto* query : {"?file_limit=0", "?file_limit=501", "?file_limit=2bytes"}) {
            req.url_params = crow::query_string(query);
            REQUIRE(router.drive_routes_for_testing().handle_get_tree(req).code == 400);
        }
    }

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('tree_user_A', 'tree_user_B')");
        txn.commit();
    }
}
