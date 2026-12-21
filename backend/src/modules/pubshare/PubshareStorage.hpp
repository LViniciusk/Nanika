#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

class PubshareStorage {
public:
    static constexpr std::size_t CHUNK_SIZE = 4 * 1024 * 1024;

    class StagedFile {
    public:
        ~StagedFile();
        StagedFile(const StagedFile&) = delete;
        StagedFile& operator=(const StagedFile&) = delete;

        void publish();

    private:
        friend class PubshareStorage;
        StagedFile(const std::string& root, std::string destination, std::string_view bytes);

        std::string destination_;
        std::string temporary_;
    };

    PubshareStorage(std::string root, std::string master_key_base64);

    bool configured() const { return master_key_.size() == 32; }

    std::string generate_wrapped_key() const;
    [[nodiscard]] StagedFile stage_chunk(uint64_t id, int index, const std::string& plaintext,
                                        const std::string& wrapped_key) const;
    std::string read_portion(uint64_t id, uint64_t offset, uint64_t length,
                             const std::string& wrapped_key) const;
    bool has_chunk(uint64_t id, int index) const;
    [[nodiscard]] StagedFile stage_thumbnail(uint64_t id, const std::string& plaintext) const;
    std::string read_thumbnail(uint64_t id) const;
    bool has_thumbnail(uint64_t id) const;
    bool delete_item(uint64_t id) const;
    void remove_stale_stages() const;

private:
    std::string chunk_path(uint64_t id, int index) const;
    std::string thumbnail_path(uint64_t id) const;
    std::string unwrap_key(const std::string& wrapped_key) const;
    static std::string read_file(const std::string& path);
    static std::string base64_encode(const unsigned char* data, std::size_t size);
    static std::string base64_decode(const std::string& value);

    std::string root_;
    std::string master_key_;
};
