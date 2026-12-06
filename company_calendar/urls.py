from django.urls import path

from . import views

app_name = "company_calendar"
urlpatterns = [
    path("", views.calendar_view, name="index"),
    path("holiday/<int:pk>/delete/", views.holiday_delete, name="holiday_delete"),
    path("rest-days/", views.rest_days, name="rest_days"),
]
