#include <catch2/catch_test_macros.hpp>
#include <crow_all.h>

#include <atomic>
#include <chrono>
#include <functional>
#include <memory>
#include <string>
#include <tuple>

namespace {
// Keep the three queues independently pumpable on one thread so the order
// of read completions, timer ticks and deferred checks is deterministic.
struct TestSocket : crow::SocketAdaptor {
    using context = asio::io_context;
    TestSocket(context& reads, context* checks)
        : crow::SocketAdaptor(reads, nullptr), checks_(*checks) {}
    context& get_io_service() { return checks_; }
    context& checks_;
};
} // namespace

TEST_CASE("Crow gives a queued read one grace interval and still expires idle sockets",
          "[http][transport][deadline]") {
    using namespace std::chrono_literals;
    using Connection = crow::Connection<TestSocket, crow::SimpleApp>;
    using tcp = asio::ip::tcp;

    crow::SimpleApp app;
    int handled = 0;
    std::size_t body_size = 0;
    CROW_ROUTE(app, "/probe").methods(crow::HTTPMethod::Post)
    ([&](const crow::request& req) {
        ++handled;
        body_size = req.body.size();
        return crow::response(200);
    });
    app.validate();
    crow::SimpleApp::mw_container_t middleware;
    std::string server = "test", date = "Mon, 21 Dec 2026 20:00:00 GMT";
    std::function<std::string()> get_date = [&date] { return date; };
    std::atomic<unsigned int> connections{4};
    asio::io_context reads, stalled_reads, ready_reads, timers, checks;
    crow::detail::task_timer deadlines(timers);
    deadlines.set_default_timeout(0); // Expire at the next one-second timer tick.
    tcp::acceptor listener(reads, {asio::ip::address_v4::loopback(), 0});
    auto open = [&](tcp::socket& client, asio::io_context& loop) {
        auto connection = std::make_shared<Connection>(loop, &app, server, &middleware,
                                                       get_date, deadlines, &checks, connections);
        client.connect(listener.local_endpoint());
        listener.accept(connection->socket());
        connection->start();
        return connection;
    };

    tcp::socket idle_client(reads), queued_client(reads), stalled_client(reads);
    tcp::socket ready_client(reads);
    auto ready = open(ready_client, ready_reads);
    auto idle = open(idle_client, reads);
    auto queued = open(queued_client, reads);
    auto stalled = open(stalled_client, stalled_reads);
    // Larger than Crow's read buffer, even if the OS completes one read eagerly.
    const std::string request =
        "POST /probe HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 8192\r\n\r\n"
        + std::string(8192, 'x');
    asio::write(queued_client, asio::buffer(request));
    asio::write(stalled_client, asio::buffer(request));

    REQUIRE(timers.run_one_for(3s) == 1);
    // Progress before the deferred check invalidates the expired deadline.
    const std::string partial = "POST /probe HTTP/1.1\r\n";
    asio::write(ready_client, asio::buffer(partial));
    REQUIRE(ready_reads.run_one_for(300ms) == 1);
    checks.run_for(200ms);
    CHECK(ready->socket().is_open());
    CHECK_FALSE(idle->socket().is_open());
    REQUIRE(queued->socket().is_open());
    REQUIRE(stalled->socket().is_open());

    // Only let the queued request progress before the next tick.
    CHECK_NOTHROW(reads.run_for(300ms));
    CHECK(handled == 1);
    CHECK(body_size == 8192);
    REQUIRE(timers.run_one_for(3s) == 1);
    checks.restart();
    checks.run_for(200ms);
    CHECK_FALSE(ready->socket().is_open());
    CHECK_FALSE(stalled->socket().is_open());
    CHECK_NOTHROW(stalled_reads.run_for(200ms));
    CHECK(handled == 1);
}
