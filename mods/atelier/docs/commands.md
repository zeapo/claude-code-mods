# atelier commands

| Command | What it does |
| --- | --- |
| `/atelier on` | The main loop becomes the design lead for this session. It answers with the config in force and the test command, as `init`, `use` and `reload` do; `/atelier status` has the rest |
| `/atelier off` | Back to an ordinary session; a run under way goes on |
| `/atelier`, `/atelier status` | The subject, the teams, the stack, then each run under way: the stage it is at, each task, the agents running, the questions waiting; then the last run that ended, in short |
| `/atelier board` | Opens the board in the browser |
| `/atelier focus [#ref] [title]` | Sets the subject the band shows; alone, clears it |
| `/atelier init` | Writes `.atelier/atelier.yml` from the toolchains found in the project. An existing file is left alone; `/atelier init force` writes it again. Both also write `.atelier/.gitignore`, which keeps everything under `.atelier/` out of git except the `.gitignore` and the yml files: an older one gets the three lines (`*`, `!.gitignore`, `!*.yml`) appended, and one with a `*` line is yours and is left alone. Add `!specs/` and `!specs/**` after the mod's lines to version the specs; what is already tracked stays tracked |
| `/atelier edit` | Opens the workflow editor in the browser, to see the run your configs make and change them (see [The workflow editor](configuration.md#the-workflow-editor)) |
| `/atelier use [name]` | Alone, lists your global configs and the one this repository uses. With a name, chooses it for the repository, in every worktree that has no file of its own; `use default` goes back |
| `/atelier save [name]` | Keeps as the global config `<name>` what the project's `.atelier/atelier.yml` sets of your own (models, efforts, agent counts), and uses it for this repository; with no project file, or nothing of the kind in it, writes a starter. Alone, writes `default`. `save <name> force` writes over an existing one |
| `/atelier reload` | Reads the config again |
| `/atelier stop [run\|layer\|all]` | Stops the run under way, and its last message reaches the lead: an orchestrator at work is told at its next tool call; an agent mid-task finishes its turn. With several under way, `stop <run id or layer>` stops one and `stop all` stops them all, each with its last message; `stop` alone lists them |
| `/atelier drop <layer> [force]` | Removes a layer's worktree after its `teardown`, keeps its branch, and takes the layer out of the stack. Refused while one of the runs under way works in it, while a layer is stacked on it, and, without `force`, while its worktree has uncommitted changes or its `teardown` fails |
