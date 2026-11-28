def var_of($rest):
  if $rest | test("^[a-z][a-z0-9]*(-[a-z0-9]+)*$") then $rest | ascii_upcase | gsub("-"; "_") else null end;

def name_of($app; $profile; $var): "\($app)-\($profile)-\($var | ascii_downcase | gsub("_"; "-"))";

def prefix_of: "\(.app)-\(.profile)-";

# The deployable app env variables: each registered member that is in the file. Only names
# import or add --env registered are members, and declared secrets keep their own kind.
def app_env($present; $registry; $declared):
  [
    $registry[] as $r
    | ($r.vars // {}) | to_entries[]
    | (($r | prefix_of) + .key) as $name
    | select($present | index($name))
    | if $declared | index($name) then
        {name: $name, declared: true, skip: "it is declared as a host or broker secret"}
      elif .value | test("^[A-Z][A-Z0-9_]*$") | not then
        {name: $name, skip: "its env name '\(.value)' isn't valid"}
      else
        {name: $name, app: $r.app, profile: $r.profile, var: .value}
      end
  ]
  | group_by(.name)
  | map(if length > 1 then .[0] | {name, skip: "more than one app profile claims it"} else .[0] end)
  | group_by(if .skip then [.name] else [.app, .profile, .var] end)
  | map(if length > 1 then (length - 1) as $n | .[] | {name, skip: "it and \($n) other name(s) give \(.var)"} else .[0] end)
  | .[];

# Whether a new app profile's prefix would make names ambiguous with a registered one.
def overlaps($app; $profile):
  ({$app, $profile} | prefix_of) as $p
  | [.[] | select((.app != $app or .profile != $profile) and (prefix_of as $q | ($p | startswith($q)) or ($q | startswith($p))))
    | "\(.app) \(.profile)"];

# Adds members {rest: VAR} to one app profile and drops the full names in $drop from every profile.
def register($app; $profile; $add; $drop):
  (if $add == {} or any(.[]; .app == $app and .profile == $profile) then . else . + [{$app, $profile, vars: {}}] end)
  | map(prefix_of as $p
    | .vars = ((.vars // {}) | with_entries(select(($p + .key) as $n | $drop | index($n) | not)))
    | if .app == $app and .profile == $profile then .vars += $add else . end);

# Env names this app profile already gives under rests other than $add's.
def clashes($app; $profile; $add):
  [.[] | select(.app == $app and .profile == $profile) | (.vars // {}) | to_entries[]
    | select((.key as $k | $add | has($k) | not) and (.value as $v | $add | any(.[]; . == $v))) | .value];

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
