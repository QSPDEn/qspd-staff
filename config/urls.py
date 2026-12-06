from django.contrib import admin
from django.contrib.auth import views as auth_views
from django.urls import include, path

from core import views as core_views

urlpatterns = [
    path("", core_views.home, name="home"),
    path("login/", auth_views.LoginView.as_view(), name="login"),
    path("logout/", auth_views.LogoutView.as_view(), name="logout"),
    path("audit/", core_views.audit_log, name="audit_log"),
    path("employees/", include("employees.urls")),
    path("imports/", include("attendance_import.urls")),
    path("calendar/", include("company_calendar.urls")),
    path("leave/", include("leave.urls")),
    path("admin/", admin.site.urls),
]
