# The lints of each group in what `clippy-driver rustc -W help` prints, read as raw lines.
[inputs]
| .[(map(startswith("Lint groups loaded by this crate:")) | index(true) // length):]
| map(capture("^\\s+clippy::(?<group>\\S+)\\s+(?<lints>clippy::.*)$"))
| map({
    (.group | gsub("-"; "_")):
      (.lints | split(",") | map(gsub("^\\s*clippy::|\\s+$"; "") | gsub("-"; "_") | select(. != "")) | sort)
  })
| add // {}
