"""Create the first login on a fresh server, from environment variables, once.

QSPD_ADMIN_USERNAME and QSPD_ADMIN_PASSWORD are read only when no user exists yet,
so changing them later never resets anyone's password.
"""

import os

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.management.base import BaseCommand

from core import audit
from core.roles import ROLE_HR, ROLE_SYSTEM_ADMIN, sync_roles


class Command(BaseCommand):
    help = "Create the first HR + system-admin user if the database has no users."

    def handle(self, *args, **options):
        User = get_user_model()
        if User.objects.exists():
            self.stdout.write("users already exist; nothing to do")
            return
        username = os.environ.get("QSPD_ADMIN_USERNAME", "").strip()
        password = os.environ.get("QSPD_ADMIN_PASSWORD", "")
        if not username or len(password) < 10:
            self.stdout.write("QSPD_ADMIN_USERNAME / QSPD_ADMIN_PASSWORD (10+ chars) not set; no user created")
            return
        sync_roles()
        user = User.objects.create_user(username=username, password=password, is_staff=True, is_superuser=True)
        user.groups.add(*Group.objects.filter(name__in=[ROLE_HR, ROLE_SYSTEM_ADMIN]))
        audit.record(None, "user.bootstrap", user, after={"username": username})
        self.stdout.write(f"created first user {username}")
