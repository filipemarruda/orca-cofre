# Runs a command in a real pseudo-terminal, the same way on Linux and macOS (their `script` differs).
import pty, sys
pty.spawn(['/bin/sh', '-c', sys.argv[1]])
