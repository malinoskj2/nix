def var_of($rest):
  if $rest | test("^[a-z][a-z0-9]*(-[a-z0-9]+)*$") then $rest | ascii_upcase | gsub("-"; "_") else null end;

def name_of($app; $profile; $var): "\($app)-\($profile)-\($var | ascii_downcase | gsub("_"; "-"))";

def prefix_of: "\(.app)-\(.profile)-";

# Sorts the file's top-level names under a registered app profile into env variables and
# names that can't be one. Declared secrets keep their own kind.
def app_env($present; $registry; $declared):
  [
    $present[] as $name
    | [$registry[] | select(prefix_of as $p | $name | startswith($p))] as $owners
    | select($owners != [])
    | if $declared | index($name) then
        {name: $name, declared: true, skip: "it is declared as a host or broker secret"}
      elif ($owners | length) > 1 then
        {name: $name, skip: "it matches more than one app profile"}
      else
        $owners[0] as $r
        | $name[($r | prefix_of | length):] as $rest
        | var_of($rest) as $var
        | if $var then
            {name: $name, app: $r.app, profile: $r.profile, var: $var}
          else
            {name: $name, skip: "'\($rest)' isn't lowercase kebab-case starting with a letter, so it has no env name"}
          end
      end
  ];

def unescape_double:
  gsub("\\\\(?<c>.)"; if .c == "n" then "\n" elif .c == "r" then "\r" elif .c == "t" then "\t"
    elif .c == "\"" or .c == "\\" then .c else "\\" + .c end);

# Parses a dotenv file into {NAME: value}. Errors name the line and variable, never a value.
def dotenv:
  reduce (split("\n") | to_entries[]) as $e ({};
    ($e.key + 1) as $n
    | ($e.value | rtrimstr("\r")) as $line
    | if $line | test("^\\s*(#|$)") then .
      else
        ($line | capture("^\\s*(export\\s+)?(?<k>[^=\\s]+)\\s*=\\s*(?<v>.*?)\\s*$")
          // error("line \($n): not NAME=value")) as $m
        | $m.k as $k
        | if $k | test("^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$") | not then
            error("line \($n): \($k) isn't UPPER_SNAKE_CASE starting with a letter")
          elif has($k) then error("line \($n): \($k) is set twice")
          else . end
        | .[$k] = (
            if $m.v | startswith("'") then
              ($m.v | capture("^'(?<s>[^']*)'\\s*(#.*)?$")
                // error("line \($n): \($k)'s quote doesn't close on its line; add multi-line values with secret add --file")).s
            elif $m.v | startswith("\"") then
              ($m.v | capture("^\"(?<s>([^\"\\\\]|\\\\.)*)\"\\s*(#.*)?$")
                // error("line \($n): \($k)'s quote doesn't close on its line; add multi-line values with secret add --file")).s
              | unescape_double
            else
              $m.v | sub("\\s+#.*$"; "") | if startswith("#") then "" else . end
            end)
      end);
