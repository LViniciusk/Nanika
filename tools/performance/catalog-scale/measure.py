"""Read-only plans and pgbench on disposable catalog-scale databases."""
import argparse
import json
import re
import statistics
import subprocess


def run(container, *command, sql):
    return subprocess.run(['docker', 'exec', '-i', container, *command], text=True,
                          input=sql, capture_output=True, check=True).stdout


def queries(count):
    return {
        'tree': f"""SELECT f.id, encrypted_name, encrypted_fdk,
            EXISTS(SELECT 1 FROM shared_links s WHERE s.file_id=f.id
            AND (s.expires_at IS NULL OR s.expires_at > now())) FROM files f
            WHERE user_id=1 AND is_upload_complete AND deleted_at IS NULL
            AND f.id>{int(count*.9)} ORDER BY id LIMIT 501""",
        'dense': """SELECT id, encrypted_name FROM files WHERE user_id=1 AND folder_id=1000
            AND is_upload_complete AND deleted_at IS NULL AND NOT is_hidden ORDER BY id LIMIT 100""",
        'sparse': """SELECT id, encrypted_name FROM files WHERE user_id=1 AND folder_id=9721
            AND is_upload_complete AND deleted_at IS NULL AND NOT is_hidden ORDER BY id LIMIT 100""",
        'preview': """SELECT sample.id FROM folders d CROSS JOIN LATERAL
            (SELECT id FROM files WHERE folder_id=d.id AND user_id=1 AND NOT is_hidden
             AND is_upload_complete AND deleted_at IS NULL ORDER BY id LIMIT 1) sample
            WHERE d.user_id=1 AND d.deleted_at IS NULL AND d.parent_id=1 ORDER BY d.id LIMIT 100""",
        'trash': """SELECT f.id,f.encrypted_name,f.deleted_at IS DISTINCT FROM p.deleted_at
            FROM files f LEFT JOIN folders p ON p.id=f.folder_id AND p.user_id=f.user_id
            WHERE f.user_id=1 AND f.deleted_at IS NOT NULL AND NOT f.is_external_cleanup_pending
            AND f.id>0 ORDER BY f.id LIMIT 501""",
        'depth': """WITH RECURSIVE chain AS (SELECT id,parent_id FROM folders WHERE id=1000 AND user_id=1
            UNION ALL SELECT f.id,f.parent_id FROM folders f JOIN chain c ON f.id=c.parent_id
            WHERE f.user_id=1) SELECT count(*) FROM chain""",
    }


def measure(container, count):
    database = f'nanika_scale_{count}'

    def psql(sql):
        return run(container, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres',
                   '-d', database, sql=sql)

    if psql("SELECT count(*) FROM files WHERE user_id=1").strip() != str(count):
        raise RuntimeError('Incomplete fixture')
    report = {'size': int(psql("SELECT pg_total_relation_size('files')")), 'plans': {}}
    for key, query in queries(count).items():
        sql = 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query
        measurements = [json.loads(psql(sql))[0] for _ in range(6)][1:]
        plan = measurements[-1]['Plan']
        report['plans'][key] = {
            'median_ms': statistics.median(m['Execution Time'] for m in measurements),
            'blocks': plan['Shared Hit Blocks'] + plan['Shared Read Blocks'],
            'plan': plan,
        }
    workload = ';\n'.join(queries(count)[key] for key in ['tree','dense','sparse','preview','trash']) + ';\n'
    for clients in (1, 8):
        output = run(container, 'pgbench', '-n', '-U', 'postgres', '-T', '8', '-c', str(clients),
                     '-j', str(min(clients, 2)), '-f', '-', database, sql=workload)
        if not re.search('failed transactions: 0 ', output):
            raise RuntimeError(output)
        report[str(clients)] = {k: float(re.search(k + ' = ([0-9.]+)', output)[1])
                                for k in ['tps','latency average']}
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('container')
    parser.add_argument('count', type=int, choices=[100000,1000000])
    args = parser.parse_args()
    print(json.dumps(measure(args.container, args.count)))
