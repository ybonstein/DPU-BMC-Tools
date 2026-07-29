#!/usr/bin/env python3
"""Behavioral checks for parse_units.py (built-image parser).

Asserts edge DIRECTION + origin and the load semantics (precedence, masking, aliases,
implicit default-deps) and cycle detection, rather than raw counts, so the semantics
can't silently regress. Self-contained: the image fixture is built in a tempdir.

Run:  python3 tests/test_parser.py   (exit 0 = pass)
"""
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import parse_units as P  # noqa: E402


def main():
    fails = []

    def check(ok, msg):
        if not ok:
            fails.append(msg)

    # --- Provenance derivation (pure function) -------------------------------
    pv = P.provenance_from_path
    a = pv("/x/meta-nvidia/meta-bluesphere/recipes-networking/lldpd/files/lldpd.service")
    check(a["sub_layer"] == "meta-bluesphere" and a["recipe"] == "lldpd" and a["vendor"] == "nvidia",
          "provenance child-layer + recipe (got %r)" % a)
    b = pv("/x/meta-nvidia/recipes-nvidia/power-manager/files/p.service")
    check(b["sub_layer"] == "meta-nvidia" and b["recipe"] == "power-manager",
          "provenance top-level recipes-* -> core sub_layer (got %r)" % b)
    c = pv("/x/meta-prime/recipes-phosphor/state/phosphor-state-manager/x.service")
    check(c["sub_layer"] == "meta-prime" and c["recipe"] == "phosphor-state-manager",
          "provenance nested recipe dir (got %r)" % c)

    # --- Cycles: only ORDERING loops (After/Before) are boot-race cycles.
    #     Requires/Wants loops are pulled-in/parallel, never a deadlock, so they must NOT be
    #     flagged as ordering cycles; hard-requirement loops get their own category. ---
    gc = P.Graph()
    gc.add_edge("req1.service", "req2.service", "requires", "inline")   # mutual Requires ->
    gc.add_edge("req2.service", "req1.service", "requires", "inline")   #   requirement cycle, NOT ordering
    gc.add_edge("ord1.service", "ord2.service", "after", "inline")      # After both ways
    gc.add_edge("ord2.service", "ord1.service", "after", "inline")      #   -> IS an ordering cycle
    gc.add_edge("mix1.service", "mix2.service", "after", "inline")      # loop closed by a
    gc.add_edge("mix2.service", "mix1.service", "wants", "inline")      #   Wants -> NEITHER cycle kind
    gc.add_edge("selfo.service", "selfo.service", "before", "inline")   # Before=self -> ordering self-cycle
    P.analyze(gc)
    cyc_groups = gc._analysis["cycles"]
    inc = {n for n in gc.nodes if gc.nodes[n].get("in_cycle")}
    check(inc == {"ord1.service", "ord2.service", "selfo.service"},
          "only ordering loops flagged in_cycle (got %r)" % sorted(inc))
    check(["ord1.service", "ord2.service"] in cyc_groups, "After/Before loop is an ordering cycle")
    check(["selfo.service"] in cyc_groups, "After=self degenerate self-cycle flagged")
    check(not any("req1.service" in c for c in cyc_groups), "mutual Requires is NOT an ordering cycle")
    check(not any("mix1.service" in c for c in cyc_groups),
          "loop closed only by a requirement edge is NOT an ordering cycle")
    req_groups = gc._analysis["requirement_cycles"]
    rinc = {n for n in gc.nodes if gc.nodes[n].get("in_req_cycle")}
    check(rinc == {"req1.service", "req2.service"},
          "only the hard-requirement loop flagged in_req_cycle (got %r)" % sorted(rinc))
    check(["req1.service", "req2.service"] in req_groups, "mutual Requires flagged as a requirement cycle")
    check(not any("ord1.service" in c for c in req_groups), "ordering loop is not also a requirement cycle")

    # --- Built-image mode (walk_image): precedence, masking, aliases, instances, drop-ins,
    #     enablement-from-symlinks (NOT [Install] text), and implicit default-deps. ---
    img = tempfile.mkdtemp(prefix="depgraph-img-")
    try:
        U = os.path.join(img, "usr", "lib", "systemd", "system")
        E = os.path.join(img, "etc", "systemd", "system")
        os.makedirs(U)
        os.makedirs(E)

        def w(path, text):
            with open(path, "w") as fh:
                fh.write(text)

        w(os.path.join(U, "alpha.service"),
          "[Unit]\nAfter=beta.service\n[Install]\nWantedBy=multi-user.target\n")
        w(os.path.join(U, "beta.service"), "[Unit]\nDescription=Beta\n")
        w(os.path.join(U, "gamma.service"), "[Unit]\nDescription=Gamma\n")
        w(os.path.join(U, "multi-user.target"), "[Unit]\nDescription=MU\n")
        w(os.path.join(U, "graphical.target"), "[Unit]\nDescription=GR\n")
        w(os.path.join(U, "foo@.service"), "[Unit]\nAfter=beta.service\n")
        w(os.path.join(U, "masked.service"), "[Unit]\nAfter=beta.service\nWants=gamma.service\n")
        # precedence: over.service differs between /usr/lib and /etc -> /etc must win
        w(os.path.join(U, "over.service"), "[Unit]\nAfter=alpha.service\n")
        w(os.path.join(E, "over.service"), "[Unit]\nAfter=beta.service\n")
        # /usr/lib default -> graphical, but /etc overrides default -> multi-user (the real root)
        os.symlink("graphical.target", os.path.join(U, "default.target"))
        os.symlink("/usr/lib/systemd/system/multi-user.target", os.path.join(E, "default.target"))
        os.symlink("beta.service", os.path.join(U, "oldname.service"))      # true alias
        os.symlink("foo@.service", os.path.join(U, "foo@1.service"))        # materialized instance
        os.symlink("/dev/null", os.path.join(E, "masked.service"))         # mask (overrides /usr/lib file)
        os.makedirs(os.path.join(E, "multi-user.target.wants"))
        os.symlink("/usr/lib/systemd/system/alpha.service",
                   os.path.join(E, "multi-user.target.wants", "alpha.service"))  # enablement
        os.makedirs(os.path.join(U, "alpha.service.d"))
        w(os.path.join(U, "alpha.service.d", "10-extra.conf"), "[Unit]\nWants=gamma.service\n")
        # implicit default deps: an opt-out service + an early-boot unit (in sysinit.wants)
        w(os.path.join(U, "noimplicit.service"), "[Unit]\nDefaultDependencies=no\nAfter=beta.service\n")
        w(os.path.join(U, "earlyboot.service"), "[Unit]\nDescription=Early\n")
        os.makedirs(os.path.join(U, "sysinit.target.wants"))
        os.symlink("../earlyboot.service", os.path.join(U, "sysinit.target.wants", "earlyboot.service"))

        gi = P.Graph()
        P.walk_image(img, gi)
        P.finalize_meta(gi)
        P.collapse_templates(gi)
        ie = {(e["source"], e["target"], e["type"], e["origin"]) for e in gi.edges}
        inodes = gi.nodes

        check(gi._image_root == "multi-user.target",
              "default.target resolves through /etc override to multi-user.target (got %r)"
              % gi._image_root)
        # masking
        check(inodes.get("masked.service", {}).get("meta", {}).get("masked") is True,
              "masked.service flagged meta.masked")
        check(not any(s == "masked.service" for (s, _t, _ty, _o) in ie),
              "masked unit emits NO outgoing edges (body not parsed)")
        # inline [Unit] kept; [Install] NOT folded (enablement is the symlink)
        check(("alpha.service", "beta.service", "after", "inline") in ie,
              "image inline After alpha->beta")
        check(("multi-user.target", "alpha.service", "wants", "symlink") in ie,
              "enablement comes from the .wants symlink")
        check(("multi-user.target", "alpha.service", "wants", "inline") not in ie,
              "[Install] WantedBy is NOT folded in image mode (no double-count)")
        # alias folding
        check("oldname.service" not in inodes, "alias oldname.service folded away (no phantom node)")
        check("oldname.service" in inodes["beta.service"]["meta"].get("aliases", []),
              "alias name recorded on canonical beta.service")
        # materialized instance: node present + template set, body NOT re-parsed
        check(inodes.get("foo@1.service", {}).get("template") == "foo@.service",
              "instance foo@1.service present with template")
        check(("foo@1.service", "beta.service", "after", "inline") not in ie,
              "materialized instance body is NOT re-parsed onto the instance")
        # drop-in merge
        check(("alpha.service", "gamma.service", "wants", "dropin") in ie,
              "drop-in Wants alpha->gamma (image mode)")
        # /etc precedence REPLACES /usr/lib (not a union)
        check(("over.service", "beta.service", "after", "inline") in ie,
              "/etc over.service wins (After=beta)")
        check(("over.service", "alpha.service", "after", "inline") not in ie,
              "/usr/lib over.service is replaced, not unioned")
        # implicit default dependencies (origin="implicit")
        check(("beta.service", "sysinit.target", "requires", "implicit") in ie,
              "service gets implicit Requires=sysinit.target")
        check(("beta.service", "basic.target", "after", "implicit") in ie,
              "service gets implicit After=basic.target")
        check(("beta.service", "shutdown.target", "conflicts", "implicit") in ie,
              "service gets implicit Conflicts=shutdown.target")
        check(("shutdown.target", "beta.service", "after", "implicit") in ie,
              "service gets implicit Before=shutdown.target (reversed to shutdown-after-unit)")
        check(not any(s == "noimplicit.service" and o == "implicit" for (s, _t, _ty, o) in ie),
              "DefaultDependencies=no opts out of all implicit deps")
        check(("multi-user.target", "shutdown.target", "conflicts", "implicit") in ie,
              "target gets implicit Conflicts=shutdown.target")
        check(("multi-user.target", "sysinit.target", "requires", "implicit") not in ie,
              "target does NOT get sysinit.target (only services/sockets do)")
        check(("earlyboot.service", "sysinit.target", "after", "implicit") not in ie,
              "early-boot unit (in sysinit.wants) is NOT ordered after sysinit.target (no loop)")
        check(("earlyboot.service", "shutdown.target", "conflicts", "implicit") in ie,
              "early-boot unit still gets the ungated shutdown conflict")
    finally:
        shutil.rmtree(img, ignore_errors=True)

    if fails:
        print("FAIL (%d):" % len(fails))
        for f in fails:
            print("  - " + f)
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
