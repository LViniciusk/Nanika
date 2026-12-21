"""Observe one row-lock wait and a concurrent catalog read in the disposable scale lab."""
import argparse
import subprocess
import time
from measure import run


def observe(container, count):
    cmd = ['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres',
           '-d', f'nanika_scale_{count}']
    if run(container, *cmd, sql="SELECT username FROM users WHERE id=1").strip() != 'scale':
        raise RuntimeError('Missing lab fixture')
    holder = subprocess.Popen(['docker','exec','-i',container,*cmd], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True)
    try:
        holder.stdin.write("BEGIN; SELECT user_id FROM drive_heads WHERE user_id=1 FOR UPDATE;\n")
        holder.stdin.flush()
        if holder.stdout.readline().strip() != 'BEGIN' or holder.stdout.readline().strip() != '1':
            raise RuntimeError('Missing row lock')
        waiter = subprocess.Popen(['docker','exec','-i',container,*cmd,'-c',
            "BEGIN; SET LOCAL lock_timeout='5s'; UPDATE files SET encrypted_name=encrypted_name "
            "WHERE id=1 AND user_id=1; ROLLBACK;"], stdout=subprocess.PIPE, text=True)
        wait_start = time.monotonic()
        while time.monotonic() - wait_start < 3:
            waiting = run(container, *cmd, sql="SELECT count(*) FROM pg_stat_activity "
                          "WHERE datname=current_database() AND wait_event_type='Lock' "
                          "AND cardinality(pg_blocking_pids(pid))>0")
            if int(waiting):
                break
        else:
            raise RuntimeError('Did not observe blocked writer')
        print(count, 'blocked writers', waiting.strip(), run(container,*cmd,sql=
            "SET statement_timeout='1s'; EXPLAIN (ANALYZE) SELECT stamp FROM drive_changes "
            "WHERE user_id=1 ORDER BY revision DESC LIMIT 1").strip().splitlines()[-1])
    finally:
        holder.communicate('ROLLBACK;\n',timeout=5)
    if waiter.wait(timeout=6) != 0:
        raise RuntimeError('Writer did not recover')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('container')
    args = parser.parse_args()
    for size in (100000, 1000000):
        observe(args.container, size)
