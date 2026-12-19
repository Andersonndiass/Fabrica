# Fábrica automática (sem OpenBot)

Arquivos:
- `config.ps1`: tudo que se ajusta (modelos, limites, nome do servidor ehai).
- `fabrica.ps1`: o orquestrador (etapas `teste`, `manha`, `construcao`, `semanal`).
- `registrar-tarefas.ps1`: cria as tarefas no Agendador do Windows.
- `logs\`: um log por dia e etapa. `estado\`: tentativas por filtro.

Agentes:
| Papel | Terminal | Modelo |
|---|---|---|
| Coordenador | `claude -p` | Sonnet (config.ps1) |
| Construtor A | `codex exec --full-auto` | GPT-6.2 Sol |
| Construtor B | `gemini --yolo` (só se A sem tokens) | padrão do Gemini |
| Auxiliar | `opencode run` | **FreeLLMAPI (grátis)** |

Proteções: lock (nunca duas execuções), motor.md (um construtor por vez), máx. 5 por lote,
1 construção + 1 correção por filtro, 30 min por construção, 2 falhas seguidas = para.
No Coordenador, `effect_publish`/`auth_logout` ficam bloqueados de verdade (`--disallowedTools`).
Nada é publicado: publicar continua manual, filtro a filtro.

## Agentes
A lista de agentes fica em `agentes.json` e é editada na tela **Agentes** do Fabrica.exe (tecla 2):
criar, editar, ligar/desligar, mudar a ordem dos construtores e excluir.
- Papéis: Coordenador (QA e publicação), Construtor (fila do Effect House, na ordem da lista), Auxiliar (radar, briefings, fechamento) e Apoio (só Comandos).
- Ferramentas: Claude Code, Codex CLI, Gemini CLI, OpenCode (FreeLLMAPI) ou outro programa.
- Sempre fica pelo menos 1 Coordenador e 1 Construtor ativos. Publicar exige Coordenador com Claude.
- Cada alteração guarda a lista anterior em `backups/`.

## Telas

### Visao geral
![Visao geral](docs/visao-geral.jpg)

### Agentes
![Agentes](docs/agentes.jpg)

### Comandos
![Comandos](docs/comandos.jpg)
