cmake_minimum_required(VERSION 3.19)
project(Nanika VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT MSVC AND NOT ENABLE_COVERAGE)
    include(CheckIPOSupported)
    check_ipo_supported(RESULT _nanika_ipo_supported OUTPUT _nanika_ipo_error)
    if(_nanika_ipo_supported)
        set(CMAKE_INTERPROCEDURAL_OPTIMIZATION_RELEASE ON)
    endif()
endif()

option(BUILD_TESTS "Compilar suite de testes" ON)
option(BUILD_AP06_LOCAL_TEST_SERVER "Build the isolated AP-06 laboratory server" OFF)
option(BUILD_MICROBENCHMARKS "Build standalone microbenchmarks (sem Catch2)" OFF)
option(ENABLE_COVERAGE "Instrumentar os testes para cobertura" OFF)
option(ENABLE_SANITIZERS "Instrumentar o backend Linux com Clang ASan e UBSan" OFF)

if(ENABLE_SANITIZERS AND (NOT CMAKE_SYSTEM_NAME STREQUAL "Linux" OR
                          NOT CMAKE_CXX_COMPILER_ID STREQUAL "Clang" OR ENABLE_COVERAGE))
    message(FATAL_ERROR "ENABLE_SANITIZERS requer Clang no Linux e ENABLE_COVERAGE=OFF")
endif()

include(FetchContent)

if(NOT WIN32)
    set(BUILD_SHARED_LIBS OFF CACHE BOOL "Build static" FORCE)
endif()

if(NOT MSVC)
    find_program(CCACHE_PROGRAM ccache)
    if(CCACHE_PROGRAM)
        set_property(GLOBAL PROPERTY RULE_LAUNCH_COMPILE "${CCACHE_PROGRAM}")
    endif()
endif()

# ----------------------------------------------------------------------
# FASE 1: DEPENDÊNCIAS DO SISTEMA
# ----------------------------------------------------------------------
find_package(Threads REQUIRED)
find_package(OpenSSL REQUIRED)

if(MSVC)
    find_package(libpqxx CONFIG REQUIRED)
    find_package(unofficial-sodium CONFIG REQUIRED)
    find_package(asio CONFIG REQUIRED)
    find_package(nlohmann_json CONFIG REQUIRED)
elseif(WIN32)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(SODIUM REQUIRED libsodium)
    pkg_check_modules(PQXX REQUIRED libpqxx)
else()
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(SODIUM REQUIRED libsodium)
endif()

# Framework de testes
if(BUILD_TESTS)
    find_package(Catch2 3 CONFIG REQUIRED)
endif()

# Cliente HTTP (CPR)
if(MSVC)
    # Native Windows uses the vcpkg CONFIG package.
    find_package(cpr CONFIG REQUIRED)
elseif(WIN32)
    find_package(cpr REQUIRED)
else()
    set(CPR_USE_SYSTEM_CURL ON CACHE BOOL "Use system cURL" FORCE)
    FetchContent_Declare(cpr
        GIT_REPOSITORY https://github.com/libcpr/cpr.git
        GIT_TAG 1.10.5
    )
    FetchContent_MakeAvailable(cpr)
    if(ENABLE_SANITIZERS)
        # CPR 1.10.5 promotes Clang's libstdc++ std::result_of warning to an error.
        target_compile_options(cpr PRIVATE -Wno-error=deprecated-declarations)
    endif()
endif()

# Banco de Dados (libpqxx) - Inteligência de Plataforma
if(NOT MSVC AND NOT WIN32)
    set(SKIP_PQXX_TESTS ON CACHE BOOL "Skip tests" FORCE)
    set(SKIP_BUILD_TEST ON CACHE BOOL "Skip tests" FORCE)
    set(BUILD_SHARED_LIBS OFF CACHE BOOL "Build static" FORCE)
    FetchContent_Declare(pqxx
        GIT_REPOSITORY https://github.com/jtv/libpqxx.git
        GIT_TAG 7.10.0
    )
    FetchContent_MakeAvailable(pqxx)
endif()

# ----------------------------------------------------------------------
# FASE 2: SEPARANDO O CÓDIGO FONTE E HEADERS
# ----------------------------------------------------------------------
set(APP_CORE_SOURCES
    src/app/DeploymentConfig.cpp
    src/app/ApiRouter.cpp
    src/observability/Telemetry.cpp
)

set(MODULE_SOURCES
    src/modules/system/routes.cpp
    src/modules/drive/routes.cpp
    src/modules/drive/catalog_routes.cpp
    src/modules/drive/catalog_mutations.cpp
    src/modules/drive/transfers_routes.cpp
    src/modules/drive/trash_routes.cpp
    src/modules/drive/storage_moves_routes.cpp
    src/modules/drive/FileManager.cpp
    src/modules/drive/FolderManager.cpp
    src/modules/drive/catalog_repository.cpp
    src/modules/drive/trash_repository.cpp
    src/modules/drive/storage_moves_repository.cpp
    src/modules/users/routes.cpp
    src/modules/users/UsersManager.cpp
    src/modules/pubshare/routes.cpp
    src/modules/pubshare/PubshareManager.cpp
    src/modules/pubshare/PubshareStorage.cpp
    src/modules/auth/routes.cpp
    src/modules/auth/AuthService.cpp
    src/modules/google_drive/routes.cpp
    src/modules/sharing/routes.cpp
    src/modules/sharing/repository.cpp
    src/modules/kasumi/routes.cpp
    src/modules/kasumi/KasumiVaultService.cpp
    src/modules/kasumi/KasumiWarmup.cpp
)

set(INFRASTRUCTURE_SOURCES
    src/infrastructure/database/DatabaseMigration.cpp
    src/infrastructure/database/DatabasePool.cpp
    src/infrastructure/email/EmailService.cpp
    src/infrastructure/google_drive/GoogleDriveService.cpp
    src/infrastructure/google_identity/GoogleJwksCache.cpp
    src/infrastructure/storage/FileChunker.cpp
    src/infrastructure/storage/WriteLease.cpp
    src/infrastructure/storage/GarbageCollector.cpp
)

set(CORE_SOURCES
    ${APP_CORE_SOURCES}
    ${MODULE_SOURCES}
    ${INFRASTRUCTURE_SOURCES}
)

set(SERVER_ENTRYPOINT_SOURCES
    src/main.cpp
    src/app/bootstrap.cpp
)

if(BUILD_TESTS)
    file(GLOB_RECURSE TEST_FILES CONFIGURE_DEPENDS "tests/*.cpp")
    list(FILTER TEST_FILES EXCLUDE REGEX "/e2e_fixture\\.cpp$")
endif()

# ----------------------------------------------------------------------
# FASE 2.1: BOOTSTRAP DE HEADERS PARA AMBIENTES LIMPOS (CI / Docker)
# ----------------------------------------------------------------------
set(CROW_GENERATED_DIR "${CMAKE_CURRENT_BINARY_DIR}/generated")
file(MAKE_DIRECTORY "${CROW_GENERATED_DIR}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS schema/authority.json schema/baseline.sql)
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/schema/authority.json" schema_json)
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/schema/baseline.sql" schema_sql)
string(REPLACE "\r\n" "\n" schema_sql "${schema_sql}")
set(schema_sql_parts "")
set(_schema_rem "${schema_sql}")
while(NOT _schema_rem STREQUAL "")
    string(LENGTH "${_schema_rem}" _schema_len)
    if(_schema_len LESS_EQUAL 8000)
        set(_schema_chunk "${_schema_rem}")
        set(_schema_rem "")
    else()
        string(SUBSTRING "${_schema_rem}" 0 8000 _schema_prefix)
        string(FIND "${_schema_prefix}" "\n" _schema_nl REVERSE)
        if(_schema_nl GREATER_EQUAL 0)
            math(EXPR _schema_cut "${_schema_nl} + 1")
        else()
            set(_schema_cut 8000)
        endif()
        string(SUBSTRING "${_schema_rem}" 0 ${_schema_cut} _schema_chunk)
        string(SUBSTRING "${_schema_rem}" ${_schema_cut} -1 _schema_rem)
    endif()
    string(APPEND schema_sql_parts "    R\"NANIKASQL(${_schema_chunk})NANIKASQL\",\n")
endwhile()
string(JSON schema_version GET "${schema_json}" version)
string(JSON schema_checksum GET "${schema_json}" checksum)
string(JSON schema_name GET "${schema_json}" name)
configure_file(schema/SchemaIdentity.hpp.in "${CROW_GENERATED_DIR}/SchemaIdentity.hpp" @ONLY)
set(CROW_SOURCE "${CMAKE_CURRENT_BINARY_DIR}/crow-1.2.0.h")
file(DOWNLOAD "https://github.com/CrowCpp/Crow/releases/download/v1.2.0/crow_all.h"
     "${CROW_SOURCE}" EXPECTED_HASH SHA256=c3ca580fd7c7b25798fa89dde8a6b21c3f51222d7539230ce026d1ffb4164798 TLS_VERIFY ON)
set(CROW_HEADER_PATH "${CROW_GENERATED_DIR}/crow_all.h")

# Configuração do ASIO atual no MSYS2/UCRT
file(READ "${CROW_SOURCE}" CROW_HEADER_CONTENT)
string(REPLACE "asio::io_service" "asio::io_context" CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
string(REPLACE "asio::ip::address::from_string" "asio::ip::make_address" CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
string(REPLACE "io_service->post(handler);" "asio::post(*io_service, handler);" CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
string(REPLACE "io_service->dispatch(handler);" "asio::dispatch(*io_service, handler);" CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
string(REPLACE "is.post(" "asio::post(is," CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")

# Latência: sem TCP_NODELAY o padrão Nagle + delayed ACK adiciona ~40 ms à
# segunda requisição em diante de uma conexão keep-alive (medido no dev:
# /health 1 ms na primeira, 41 ms nas seguintes). O option é aplicado depois do
# accept, pois o ASIO substitui o descritor do socket ao aceitar a conexão.
# O patch é idempotente.
string(REPLACE
    "                      if (!ec)\n                      {\n                          asio::post(is,"
    "                      if (!ec)\n                      {\n                          error_code option_ec;\n                          p->socket().set_option(tcp::no_delay(true), option_ec);\n                          asio::post(is,"
    CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")

# O Crow 1.2.0 não possui 402 no mapa de status e responde 500 quando a API
# devolve "quota excedida" (contrato documentado no swagger). Registramos 402.
if(NOT CROW_HEADER_CONTENT MATCHES "402 Payment Required")
    string(REPLACE
        "{status::BAD_REQUEST, \"HTTP/1.1 400 Bad Request\\r\\n\"},"
        "{402, \"HTTP/1.1 402 Payment Required\\r\\n\"},\n              {status::BAD_REQUEST, \"HTTP/1.1 400 Bad Request\\r\\n\"},"
        CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
endif()
foreach(status_line IN ITEMS "422 Unprocessable Entity" "507 Insufficient Storage")
    string(SUBSTRING "${status_line}" 0 3 status_code)
    string(REPLACE "{status::BAD_REQUEST,"
        "{${status_code}, \"HTTP/1.1 ${status_line}\\r\\n\"},\n              {status::BAD_REQUEST,"
        CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
endforeach()
# Make the matched route template available to global middleware. Crow stores
# the rule for the life of the router. Keep user-supplied URLs out of telemetry.
if(NOT CROW_HEADER_CONTENT MATCHES "nanika_route_pattern")
    string(REPLACE
        "        void* middleware_context{};"
        "        const std::string* nanika_route_pattern{};\n        void* middleware_context{};"
        CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
    string(REPLACE
        "            HTTPMethod method_actual = req.method;"
        "            req.nanika_route_pattern = nullptr;\n            HTTPMethod method_actual = req.method;"
        CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
    string(REPLACE
        "                found->method = method_actual;\n                return found;"
        "                if (found->rule_index > RULE_SPECIAL_REDIRECT_SLASH)\n                    req.nanika_route_pattern = &per_methods_[static_cast<int>(method_actual)].rules[found->rule_index]->rule_;\n                found->method = method_actual;\n                return found;"
        CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
endif()
# Resolve after parsing the headers so a split request line is complete and
# preflight can run CORS first. Reject unmatched routes before reading the body.
string(REPLACE [=[
        void handle_url()
        {
            routing_handle_result_ = handler_->handle_initial(req_, res);
            // if no route is found for the request method, return the response without parsing or processing anything further.
            if (!routing_handle_result_->rule_index)
            {
                parser_.done();
                need_to_call_after_handlers_ = true;
                complete_request();
            }
        }

        void handle_header()
        {
]=] [=[
        void handle_url() {}

        void handle_header()
        {
            if (req_.method != HTTPMethod::Options)
            {
                routing_handle_result_ = handler_->handle_initial(req_, res);
                if (!routing_handle_result_->rule_index)
                {
                    parser_.done();
                    add_keep_alive_ = false;
                    close_connection_ = true;
                    res.set_header("Connection", "close");
                    need_to_call_after_handlers_ = true;
                    complete_request();
                    return;
                }
            }
]=] CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
# Let the pending write finish before closing a response rejected at headers.
string(REPLACE "                  if (error_while_reading)"
    "                  if (error_while_reading && !self->close_connection_)"
    CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
string(REPLACE [=[
                    need_to_call_after_handlers_ = true;
                    handler_->handle(req_, res, routing_handle_result_);
]=] [=[
                    need_to_call_after_handlers_ = true;
                    if (req_.method == HTTPMethod::Options)
                        routing_handle_result_ = handler_->handle_initial(req_, res);
                    if (!res.completed_)
                        handler_->handle(req_, res, routing_handle_result_);
]=] CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
# Crow 1.2 can expire a read while its I/O thread is busy with other requests.
# Defer closure behind completed reads. If data is still buffered in the
# kernel, allow one extra interval before closing a stalled connection.
string(REPLACE [=[
            task_timer_.cancel(task_id_);
        }

        void start_deadline(/*int timeout = 5*/)
        {
            cancel_deadline_timer();

            auto self = this->shared_from_this();
            task_id_ = task_timer_.schedule([self] {
                if (!self->adaptor_.is_open())
                {
                    return;
                }
                self->adaptor_.shutdown_readwrite();
                self->adaptor_.close();
            });
]=] [=[
            deadline_check_pending_ = false;
            task_timer_.cancel(task_id_);
        }

        bool deadline_check_pending_{};

        void start_deadline(bool allow_read_grace = true)
        {
            cancel_deadline_timer();
            auto self = this->shared_from_this();
            task_id_ = task_timer_.schedule([self, allow_read_grace] {
                self->task_id_ = 0;
                if (!self->adaptor_.is_open())
                    return;

                // Let already completed reads run first. They cancel this check
                // even when Asio has consumed all bytes from the kernel buffer.
                self->deadline_check_pending_ = true;
                asio::post(self->adaptor_.get_io_service(), [self, allow_read_grace] {
                    if (!self->deadline_check_pending_ || !self->adaptor_.is_open())
                        return;
                    self->deadline_check_pending_ = false;
                    if (allow_read_grace)
                    {
                        error_code ec;
                        const auto pending = self->adaptor_.raw_socket().available(ec);
                        if (!ec && pending > 0)
                        {
                            self->start_deadline(false);
                            return;
                        }
                    }
                    self->adaptor_.shutdown_readwrite();
                    self->adaptor_.close();
                });
            });
]=] CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")

# A read completion may already be queued when the timer closes its socket.
string(REPLACE "                  bool error_while_reading = true;"
    "                  if (!self->adaptor_.is_open()) return;\n                  bool error_while_reading = true;"
    CROW_HEADER_CONTENT "${CROW_HEADER_CONTENT}")
if(NOT CROW_HEADER_CONTENT MATCHES "allow_read_grace" OR
   NOT CROW_HEADER_CONTENT MATCHES "if \\(!self->adaptor_\\.is_open\\(\\)\\) return;")
    message(FATAL_ERROR "Crow read deadline patch did not apply")
endif()
file(CONFIGURE OUTPUT "${CROW_HEADER_PATH}" CONTENT "${CROW_HEADER_CONTENT}" @ONLY)
include_directories(BEFORE "${CROW_GENERATED_DIR}")

set(JWT_BUILD_EXAMPLES OFF CACHE BOOL "Build jwt-cpp examples")
FetchContent_Declare(jwt_cpp
    GIT_REPOSITORY https://github.com/Thalhammer/jwt-cpp.git
    GIT_TAG v0.7.0
)
FetchContent_MakeAvailable(jwt_cpp)

if(MSVC)
    set(NANIKA_PQXX_TARGET libpqxx::pqxx)
    set(NANIKA_SODIUM_TARGET unofficial-sodium::sodium)
    set(NANIKA_ASIO_TARGET asio::asio)
    set(NANIKA_JSON_TARGET nlohmann_json::nlohmann_json)
    set(NANIKA_PLATFORM_INCLUDE_DIRS)
    set(NANIKA_PLATFORM_LIBRARY_DIRS)
    set(NANIKA_PLATFORM_LINK_LIBS ws2_32 mswsock crypt32 bcrypt)
elseif(WIN32)
    # Keep the existing MSYS2/MinGW pkg-config path for local development.
    set(NANIKA_PQXX_TARGET ${PQXX_LIBRARIES})
    set(NANIKA_SODIUM_TARGET ${SODIUM_LIBRARIES})
    set(NANIKA_ASIO_TARGET)
    set(NANIKA_JSON_TARGET)
    set(NANIKA_PLATFORM_INCLUDE_DIRS ${PQXX_INCLUDE_DIRS} ${SODIUM_INCLUDE_DIRS})
    set(NANIKA_PLATFORM_LIBRARY_DIRS ${PQXX_LIBRARY_DIRS} ${SODIUM_LIBRARY_DIRS})
    set(NANIKA_PLATFORM_LINK_LIBS ws2_32 mswsock crypt32 bcrypt)
else()
    set(NANIKA_PQXX_TARGET pqxx)
    set(NANIKA_SODIUM_TARGET ${SODIUM_LIBRARIES})
    set(NANIKA_ASIO_TARGET)
    set(NANIKA_JSON_TARGET)
    set(NANIKA_PLATFORM_INCLUDE_DIRS ${SODIUM_INCLUDE_DIRS})
    set(NANIKA_PLATFORM_LIBRARY_DIRS ${SODIUM_LIBRARY_DIRS})
    set(NANIKA_PLATFORM_LINK_LIBS)
endif()

option(NANIKA_ENABLE_OTEL "Build the OpenTelemetry OTLP/HTTP trace exporter" OFF)
if(NANIKA_ENABLE_OTEL)
    set(OTELCPP_WITH_OTLP_HTTP ON CACHE BOOL "" FORCE)
    set(OTELCPP_BUILD_TESTING OFF CACHE BOOL "" FORCE)
    set(OTELCPP_WITH_EXAMPLES OFF CACHE BOOL "" FORCE)
    set(OTELCPP_WITH_FUNC_TESTS OFF CACHE BOOL "" FORCE)
    # CMake's GIT_SHALLOW requires a branch or tag. Fetch the pinned revision
    # directly instead, including just the proto submodule at its recorded SHA.
    find_package(Git REQUIRED)
    set(_otel_revision c7b64ec660c1b6c65dff0932b3d1c3483bc6db64) # v1.30.0
    FetchContent_Declare(nanika_opentelemetry
        SOURCE_DIR "${FETCHCONTENT_BASE_DIR}/nanika_opentelemetry-${_otel_revision}"
        DOWNLOAD_COMMAND "${GIT_EXECUTABLE}" init --quiet <SOURCE_DIR>
        COMMAND "${GIT_EXECUTABLE}" -C <SOURCE_DIR> fetch --depth=1 --no-tags
                https://github.com/open-telemetry/opentelemetry-cpp.git ${_otel_revision}
        COMMAND "${GIT_EXECUTABLE}" -C <SOURCE_DIR> checkout --quiet --detach ${_otel_revision}
        COMMAND "${GIT_EXECUTABLE}" -C <SOURCE_DIR> submodule update --init --depth=1
                -- third_party/opentelemetry-proto
        UPDATE_COMMAND ""
    )
    FetchContent_MakeAvailable(nanika_opentelemetry)
endif()

set(NANIKA_COMMON_LIBS
    Threads::Threads
    ${NANIKA_PQXX_TARGET}
    ${NANIKA_SODIUM_TARGET}
    ${NANIKA_JSON_TARGET}
    jwt-cpp::jwt-cpp
    OpenSSL::SSL
    OpenSSL::Crypto
    cpr::cpr
    ${NANIKA_ASIO_TARGET}
    ${NANIKA_PLATFORM_LINK_LIBS}
)

function(configure_nanika_platform target)
    target_include_directories(${target} PRIVATE include src ${NANIKA_PLATFORM_INCLUDE_DIRS})
    if(MSVC)
        target_compile_definitions(${target} PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    endif()
    if(NANIKA_PLATFORM_LIBRARY_DIRS)
        target_link_directories(${target} PRIVATE ${NANIKA_PLATFORM_LIBRARY_DIRS})
    endif()
    target_link_libraries(${target} PRIVATE ${NANIKA_COMMON_LIBS})
    if(NANIKA_ENABLE_OTEL)
        target_sources(${target} PRIVATE src/observability/Tracing.cpp)
        target_compile_definitions(${target} PRIVATE NANIKA_ENABLE_OTEL=1)
        target_link_libraries(${target} PRIVATE opentelemetry_exporter_otlp_http)
    endif()
    if(ENABLE_SANITIZERS)
        target_compile_options(${target} PRIVATE
            -O1 -g -fno-omit-frame-pointer
            -fsanitize=address,undefined -fno-sanitize-recover=undefined)
        target_link_options(${target} PRIVATE -fsanitize=address,undefined)
    endif()
endfunction()

function(configure_asio_compat target)
    if(MSVC)
        target_compile_options(${target} PRIVATE /UASIO_NO_DEPRECATED /UBOOST_ASIO_NO_DEPRECATED)
    elseif(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(${target} PRIVATE -UASIO_NO_DEPRECATED -UBOOST_ASIO_NO_DEPRECATED)
    endif()
endfunction()

# ----------------------------------------------------------------------
# FASE 3: CONSTRUINDO O SERVIDOR (Produção)
# ----------------------------------------------------------------------
add_executable(savebox_server ${SERVER_ENTRYPOINT_SOURCES} ${CORE_SOURCES})

function(enable_project_warnings target)
    if(MSVC)
        target_compile_options(${target} PRIVATE /W4 /utf-8)
    elseif(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(${target} PRIVATE -Wall -Wextra -Wpedantic)
    endif()
endfunction()

enable_project_warnings(savebox_server)
configure_nanika_platform(savebox_server)
configure_asio_compat(savebox_server)

if(BUILD_AP06_LOCAL_TEST_SERVER)
    add_executable(nanika_ap06_local_server ${SERVER_ENTRYPOINT_SOURCES} ${CORE_SOURCES})
    target_compile_definitions(nanika_ap06_local_server PRIVATE NANIKA_AP06_LOCAL_TEST_SERVER=1)
    target_sources(nanika_ap06_local_server PRIVATE tests/e2e_fixture_support.cpp)
    target_include_directories(nanika_ap06_local_server PRIVATE tests)
    configure_nanika_platform(nanika_ap06_local_server)
    configure_asio_compat(nanika_ap06_local_server)
    enable_project_warnings(nanika_ap06_local_server)
    if(BUILD_TESTS)
        add_executable(nanika_ap06_tests tests/main_test.cpp tests/integration/test_b98_rate_limit_ban_cache.cpp
            tests/e2e_fixture_support.cpp ${CORE_SOURCES})
        target_compile_definitions(nanika_ap06_tests PRIVATE NANIKA_TESTING=1 NANIKA_AP06_LOCAL_TEST_SERVER=1)
        target_include_directories(nanika_ap06_tests PRIVATE tests)
        configure_nanika_platform(nanika_ap06_tests)
        configure_asio_compat(nanika_ap06_tests)
        enable_project_warnings(nanika_ap06_tests)
        target_link_libraries(nanika_ap06_tests PRIVATE Catch2::Catch2)
    endif()
endif()

# ----------------------------------------------------------------------
# FASE 4: CONSTRUINDO OS TESTES (Laboratório)
# ----------------------------------------------------------------------
if(BUILD_TESTS)
    add_executable(savebox_tests ${TEST_FILES} ${CORE_SOURCES})

    target_compile_definitions(savebox_tests PRIVATE NANIKA_TESTING=1)
    target_include_directories(savebox_tests PRIVATE tests)
    configure_nanika_platform(savebox_tests)
    target_link_libraries(savebox_tests PRIVATE Catch2::Catch2)
    configure_asio_compat(savebox_tests)
    enable_project_warnings(savebox_tests)

    if(ENABLE_COVERAGE AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(savebox_tests PRIVATE -O0 -g --coverage)
        target_link_options(savebox_tests PRIVATE --coverage)
    endif()

    add_executable(nanika_e2e_fixture tests/e2e_fixture.cpp tests/e2e_fixture_support.cpp ${CORE_SOURCES})
    target_include_directories(nanika_e2e_fixture PRIVATE tests)
    configure_nanika_platform(nanika_e2e_fixture)
    configure_asio_compat(nanika_e2e_fixture)
    enable_project_warnings(nanika_e2e_fixture)
endif()

if(BUILD_MICROBENCHMARKS)
    add_executable(nanika_microbench EXCLUDE_FROM_ALL
        benchmarks/microbench.cpp
        src/infrastructure/storage/FileChunker.cpp
        src/infrastructure/storage/WriteLease.cpp
    )
    target_include_directories(nanika_microbench PRIVATE include src ${NANIKA_PLATFORM_INCLUDE_DIRS})
    if(NANIKA_PLATFORM_LIBRARY_DIRS)
        target_link_directories(nanika_microbench PRIVATE ${NANIKA_PLATFORM_LIBRARY_DIRS})
    endif()
    target_link_libraries(nanika_microbench PRIVATE
        Threads::Threads
        ${NANIKA_SODIUM_TARGET}
        jwt-cpp::jwt-cpp
        OpenSSL::Crypto
    )
    configure_asio_compat(nanika_microbench)
    enable_project_warnings(nanika_microbench)
endif()

