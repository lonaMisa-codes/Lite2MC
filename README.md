# lite2mc

Convert Litematica `.litematic` builds into a **Minecraft Bedrock** `.mcpack`, so huge Java builds can be pasted into Bedrock (Windows, Android, iOS, consoles with add-on support).

- **Runs in your browser**, on phones and tablets too. Nothing is uploaded.
- Splits the build into 64×64×64 `.mcstructure` pieces and generates `.mcfunction` files that paste them with `/structure load`.
- No dependencies, no build step.

## Use it online

Host this repo with GitHub Pages (Settings → Pages → Deploy from branch → `main` / root), then open the page and:

1. Choose your `.litematic`.
2. Pick a pack name and where to paste (where you stand, or fixed coordinates).
3. Press **Convert**, download the `.mcpack`, and follow the on-screen steps.

## In Minecraft

1. Open the `.mcpack` (it imports itself).
2. Create/open a world (Superflat is easiest), **enable cheats**, and activate the pack under *Behavior Packs*.
3. Stand on the build's lowest west/north corner and run:
   ```
   /function <name>/ticking_on
   /function <name>/load_all
   ```
4. If pieces are missing, walk to the middle of the build and run `load_all` again (it is safe to repeat). Then `/function <name>/ticking_off`.

`col_X_Z` functions paste a single column of pieces if you want to do it in sections.

### Things to know

- The Bedrock overworld is 384 blocks tall (Y −64 to 319): start low enough that `Y + height ≤ 320`.
- Chunks must be loaded for `/structure load` to finish; that is what `ticking_on` is for.
- Not carried over: entities, chest/sign contents, waterlogging.
- Java→Bedrock block states are best-effort. Stairs, slabs, logs, trapdoors, fences and panes are handled; check anything unusual with a small test first. Use **Advanced → Block overrides** to remap a block, e.g.

  ```json
  {"minecraft:spruce_trapdoor": {"name": "minecraft:spruce_trapdoor", "states": {"direction": 0, "open_bit": true}}}
  ```
  Keys are `minecraft:name` or `minecraft:name[prop=value,…]` (props sorted by name).

## Command line

`lite2mc.py` (Python 3.8+, numpy) does the same thing:

```
python lite2mc.py build.litematic -n mybuild --origin 100 64 -200 --skip-air
```

## Files

| File | Purpose |
| --- | --- |
| `index.html` | The web app |
| `core.js` | Converter (browser + Node 18+) |
| `lite2mc.py` | Command-line version |

## License

MIT
