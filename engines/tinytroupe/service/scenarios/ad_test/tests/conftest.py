# SPDX-License-Identifier: Apache-2.0
"""TinyTroupe writes a log file into the working directory when imported; the image's folders are read-only.
Run these tests from a scratch folder so importing it works there too."""
import os
import tempfile

os.chdir(tempfile.mkdtemp(prefix="ad-test-tests-"))
