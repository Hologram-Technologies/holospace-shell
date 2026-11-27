// A program for the terminal's tests: the first argument says what it does.
//   draw    clears the screen, writes three lines, then redraws parts of them with cursor moves, a carriage return
//           and an erase, so a terminal shows exactly these rows, and one that drops control sequences does not:
//             ALPHA              right
//             beTA
//             gamma
//             count 3
//             end
//   lines   reads its input a line at a time and answers each with "> " and the line in capitals, as it comes;
//           at the end of the input it says "bye"
use std::io::{BufRead, Write};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut out = std::io::stdout();
    match args.get(1).map(String::as_str) {
        Some("draw") => {
            let steps = [
                "\x1b[2J\x1b[Halpha\r\nbeta\r\ngamma\r\n",
                "\x1b[3A\x1b[2KALPHA",
                "\x1b[2;3HTA",
                "\x1b[4;1Hcount 1\rcount 2\rcount 3",
                "\x1b[1;20Hright",
                "\x1b[5;1Hend\r\n",
            ];
            for step in steps {
                out.write_all(step.as_bytes()).unwrap();
                out.flush().unwrap();
            }
        }
        Some("lines") => {
            for line in std::io::stdin().lock().lines() {
                let line = line.unwrap();
                writeln!(out, "> {}", line.to_uppercase()).unwrap();
                out.flush().unwrap();
            }
            writeln!(out, "bye").unwrap();
        }
        other => {
            eprintln!("unknown command {other:?}");
            std::process::exit(2);
        }
    }
}
