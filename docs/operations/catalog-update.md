# Atualização offline do catálogo

Instalações novas recebem o esquema v1 da imagem. Para uma instalação existente com a assinatura original da 0.1.0 (`b0216d1c`), o servidor novo recusa a abertura até que o catálogo seja atualizado. O comando abaixo funciona com o código desta revisão e Python 3.12. O PostgreSQL deve ser 15 ou superior.

1. Guarde as imagens antigas por digest, a configuração, os segredos e um backup verificado do PostgreSQL e de todo o armazenamento, usando as ferramentas da instalação atual. Teste a restauração numa instância isolada.
2. Interrompa todas as réplicas do backend, transferências e rotinas que escrevem na instância. Deixe o PostgreSQL ligado.
3. Na raiz do repositório, defina `PG_CONTAINER`, `PGDATABASE` e `PGUSER` para a instância escolhida. Execute a simulação. Omita `--container "$PG_CONTAINER"` para usar o `psql` local com as variáveis de conexão do PostgreSQL.

```sh
python3 tools/operations/upgrade_catalog.py --container "$PG_CONTAINER" --database "$PGDATABASE" --user "$PGUSER"
```

A simulação toma locks, aplica as alterações e valida o resultado antes de desfazer a transação. O comando verifica a assinatura da origem e do destino. Um banco com alterações manuais ou sem identidade conhecida é recusado. Havendo conflitos, use as consultas abaixo com um administrador. A raiz tem `parent_id` nulo. As consultas listam identificadores, sem expor nomes.

```sql
SELECT parent_id, array_agg(id ORDER BY id) AS items
FROM pubshare_items
GROUP BY parent_id, lower(name)
HAVING count(*) > 1;

SELECT d.user_id, d.parent_id, d.id AS folder, f.id AS file
FROM folders d JOIN files f ON d.user_id=f.user_id AND d.name_hash=f.name_hash
    AND d.parent_id IS NOT DISTINCT FROM f.folder_id
WHERE d.deleted_at IS NULL AND f.deleted_at IS NULL;
```

Resolva as colisões com a versão anterior, conferindo reservas pendentes. Repita o backup e a simulação. A atualização não elimina nem renomeia arquivos para resolver conflitos.

4. Após a simulação bem-sucedida, aplique a alteração na janela de manutenção.

```sh
python3 tools/operations/upgrade_catalog.py --container "$PG_CONTAINER" --database "$PGDATABASE" --user "$PGUSER" --apply
```

5. Verifique a assinatura novamente, rode o novo servidor com `--check-schema`, inicie uma réplica e valide configuração, listagem e transferência de um arquivo de teste. Depois retome as demais réplicas. A operação é idempotente. Para retornar à versão anterior, restaure o conjunto anterior em volumes vazios e valide antes de redirecionar o tráfego.

## Operação do Pubshare

O nome fica reservado desde o início do upload. Se a transferência ficar duas horas sem gravar dados novos, inclusive em pausa, a reserva torna-se elegível para limpeza. A retenção de arquivos prontos usa a data de conclusão. O processo de limpeza inicia com o backend e roda a cada cinco minutos. Remoções físicas que falham ficam em `pubshare_pending_deletes` para novas tentativas. Monitore quantidade, idade e tentativas, além do espaço no volume. Não reutilize IDs nem reinicie a sequência.

A regressão `bash tools/quality/check_catalog_upgrade.sh` cria um PostgreSQL isolado e verifica colisões, simulação, atualização, reexecução, restauração e recusa de alterações inesperadas.
