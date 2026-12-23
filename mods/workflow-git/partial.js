// Commit of part of a file: what the Commit view and the write agree on. A block is a run of changed lines, named by
// its ranges as `git diff -U0` writes them: [old start, old count, new start, new count]. The write is in gitops.js.
import { exec } from "herdr";
import { READ, MAX_LINES, MAX_LINE } from "./diff.js";

// One set of diff flags for the screen and the write, whatever the user's git config says.
export const PICK_GIT = ["--literal-pathspecs", "-c", "diff.suppressBlankEmpty=false"];
export const PICK_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--inter-hunk-context=0", "--full-index", "--no-renames"];
// Context past the end of any file: the whole file is one hunk, so a block has one place whatever else is picked.
export const WHOLE = "--unified=100000000";

export const rangeKey = (range) => range.join(",");
// exec cuts its output here.
const CUT = 8 * 1024 * 1024 - 65536;
const PLAIN = /^(diff --git |index |--- |\+\+\+ )/;

// A modified file's diff against HEAD as the Commit view shows it, with what its blocks are bound to: {lines, from,
// to} (the blobs of HEAD and of the file as git add would take it), or {lines, why} when it can only go whole.
export async function readPickDiff(root, on, path) {
  const r = await exec("git", [...READ, ...PICK_GIT, "diff", "HEAD", "--unified=3", ...PICK_DIFF, "--", path], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git diff failed");
  const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return { lines: null, why: "no text diff" };
  const lines = all.slice(first), head = all.slice(0, first);
  const index = head.map((l) => /^index ([0-9a-f]+)\.\.([0-9a-f]+) (100644|100755)$/.exec(l)).find(Boolean);
  if (!index || !head.every((l) => PLAIN.test(l))) return { lines, why: "a change of mode or type" };
  // A UTF-16 unit is at most 3 bytes of exec's output.
  if (r.stdout.length * 3 >= CUT || lines.length > MAX_LINES) return { lines, why: "the diff is too long to pick blocks in" };
  if (lines.some((l) => l.length > MAX_LINE)) return { lines, why: "a line is too long to show whole" };
  return { lines, from: index[1], to: index[2] };
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// The blocks of a diff's lines from its first hunk header on: [{at, end, range}], at and end - the indexes of the
// block's first and last line.
export function blocksOf(lines) {
  const out = [];
  let old = 0, next = 0, cur = null;
  const close = () => {
    if (!cur) return;
    const oc = old - cur.old, nc = next - cur.next;
    out.push({ at: cur.at, end: cur.end, range: [oc ? cur.old + 1 : cur.old, oc, nc ? cur.next + 1 : cur.next, nc] });
    cur = null;
  };
  lines.forEach((line, i) => {
    const c = line[0];
    if (c === "-" || c === "+") {
      cur ??= { at: i, old, next };
      cur.end = i;
      if (c === "-") old++; else next++;
    } else if (c === "\\") {
      if (cur) cur.end = i;
    } else {
      close();
      const m = c === "@" ? HUNK.exec(line) : null;
      if (m) { old = m[2] === "0" ? +m[1] : +m[1] - 1; next = m[4] === "0" ? +m[3] : +m[3] - 1; }
      else { old++; next++; }
    }
  });
  close();
  return out;
}

// Build 1, bytes only: the whole-file patch of one file (file 1) with the blocks not named dropped: their + lines go,
// their - lines become context. Written to file 2 with the hunk header counted again; prints how many blocks it saw.
// Exit 3: a named block isn't in the patch.
export const FILTER = String.raw`use strict; use warnings;
sub fail { print STDERR @_; exit 2 }
my ($in, $out, @want) = @ARGV;
my %want = map { $_ => 0 } @want;
open(my $r, "<:raw", $in) or fail("can't read $in: $!\n");
my (@head, @body, $hunk);
while (my $l = <$r>) {
  if ($l =~ /^@@ /) { fail("more than one hunk\n") if defined $hunk; $hunk = $l; next; }
  if (defined $hunk) { push @body, $l } else { push @head, $l }
}
close($r);
fail("no text change: binary, or only the mode\n") unless defined $hunk;
fail("not a plain change of one file\n") if grep(!/^(diff --git |index |--- |\+\+\+ )/, @head) || grep(/^diff --git /, @head) != 1;
my ($os, $ol, $ns, $nl) = $hunk =~ /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/ or fail("bad hunk header\n");
$ol //= 1; $nl //= 1;
fail("the hunk isn't the whole file\n") if $os != ($ol ? 1 : 0) || $ns != ($nl ? 1 : 0);
my (@outl, @blk);
my ($old, $new, $o0, $n0, $seen) = (0, 0, 0, 0, 0);
my $flush = sub {
  return unless @blk;
  my ($oc, $nc) = ($old - $o0, $new - $n0);
  my $key = join(",", $oc ? $o0 + 1 : $o0, $oc, $nc ? $n0 + 1 : $n0, $nc);
  my $keep = exists $want{$key};
  $want{$key}++ if $keep;
  $seen++;
  my $gone = 0;
  for my $l (@blk) {
    my $t = substr($l, 0, 1);
    if ($t eq "\\") { push @outl, $l unless $gone }
    elsif ($keep) { push @outl, $l }
    elsif ($t eq "-") { push @outl, " " . substr($l, 1); $gone = 0 }
    else { $gone = 1 }
  }
  @blk = ();
};
for my $l (@body) {
  my $t = substr($l, 0, 1);
  if ($t eq "-" || $t eq "+") { ($o0, $n0) = ($old, $new) unless @blk; push @blk, $l; if ($t eq "-") { $old++ } else { $new++ } }
  elsif ($t eq "\\") { if (@blk) { push @blk, $l } else { push @outl, $l } }
  elsif ($t eq " ") { $flush->(); push @outl, $l; $old++; $new++ }
  else { fail("unexpected line in the patch\n") }
}
$flush->();
fail("the patch doesn't add up\n") if $old != $ol || $new != $nl;
my @missing = grep { $want{$_} != 1 } sort keys %want;
if (@missing) { print STDERR "not in the diff: @missing\n"; exit 3 }
my ($oc, $nc) = (0, 0);
for (@outl) { my $t = substr($_, 0, 1); $oc++ if $t eq " " || $t eq "-"; $nc++ if $t eq " " || $t eq "+" }
open(my $w, ">:raw", $out) or fail("can't write $out: $!\n");
print $w @head;
printf $w "@@ -%d,%d +%d,%d @@\n", ($oc ? 1 : 0), $oc, ($nc ? 1 : 0), $nc;
print $w @outl;
close($w) or fail("can't write $out: $!\n");
print "$seen\n";
`;

// Build 2, for the check: the blob of HEAD with the named blocks spliced in from the snapshot's blob, by line
// numbers alone, written to a file.
export const SPLICE = String.raw`use strict; use warnings;
sub fail { print STDERR @_; exit 2 }
my ($from, $to, $out, @pick) = @ARGV;
sub blob {
  my ($sha) = @_;
  open(my $fh, "-|", "git", "cat-file", "blob", $sha) or fail("can't run git: $!\n");
  binmode($fh);
  local $/;
  my $d = <$fh>;
  close($fh) or fail("git cat-file blob $sha failed\n");
  return defined $d ? $d : "";
}
my @old = split /(?<=\n)/, blob($from);
my @new = split /(?<=\n)/, blob($to);
my ($at, @res) = (0);
for my $r (sort { $a->[2] <=> $b->[2] } map { [split /,/] } @pick) {
  my ($o, $oc, $n, $nc) = @$r;
  my $start = $oc ? $o - 1 : $o;
  fail("blocks overlap or run past the file\n") if $start < $at || $start + $oc > @old || ($nc && ($n < 1 || $n - 1 + $nc > @new));
  push @res, @old[$at .. $start - 1];
  push @res, @new[$n - 1 .. $n + $nc - 2] if $nc;
  $at = $start + $oc;
}
push @res, @old[$at .. $#old];
open(my $w, ">:raw", $out) or fail("can't write $out: $!\n");
print $w @res;
close($w) or fail("can't write $out: $!\n");
`;
