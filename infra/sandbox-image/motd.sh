# Printed when an interactive shell starts.
case $- in
  *i*)
    printf '%s\n' \
      'Agent Drive sandbox' \
      '  /drive      Your encrypted drive. Files here are kept.' \
      '  /workspace  Fast local disk for git, npm and builds. Not saved to your drive; deleted with the sandbox.'
    ;;
esac
